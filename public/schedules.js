// One saved-task page, using the same model picker, dialogs, chat launcher and notifications as the rest of Poly.
import { poly, shell } from './core.js';
import { refreshSchedules } from './notify.js';
import { age, agentName, nextRunLabel } from './projects.js';
export { refreshSchedules };
const { el, icon } = poly.ui;
const enc = encodeURIComponent;
export function openSchedules() { poly.settings.open('scheduled'); }
// A new task for this chat each time: a chat holds as many scheduled tasks as the user sets, as a Claude session
// holds as many jobs as `CronCreate` makes (`CronList` lists them), each edited from Scheduled tasks by its own row.
export async function scheduleThisChat() {
  const chat = poly.state.chat;
  if (!chat) throw new Error('Open a chat first.');
  if (poly.state.project?.connection) throw new Error('Scheduled tasks use local chats.');
  return editSchedule(null, chat);
}

// A day's time and weekdays are kept as the person set them, on the clock of the zone they were set in, which the
// scheduler runs them by (`src/schedules.ts` `nextAt`, as the Codex app keeps its schedules): this Mac's zone for a task
// set here. A task set before the zone was kept has none, and its time is UTC, as that dialog said; its words say so.
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const PLURAL_DAYS = ['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays'];
const here = Intl.DateTimeFormat().resolvedOptions().timeZone;
const zoneOf = cadence => cadence.timeZone ?? 'UTC';
const sorted = days => [...days].sort((a, b) => a - b);
const clockWords = time => { const [hour, minute] = time.split(':').map(Number); const at = new Date(); at.setHours(hour, minute, 0, 0); return at.toLocaleTimeString(undefined, { timeStyle: 'short' }); };
const same = (a, b) => a.length === b.length && a.every((value, index) => value === b[index]);
// The Codex app's summaries (`settings.automations.scheduleSummary.*`).
function scheduleWords(cadence) {
  if (cadence.kind === 'once') return 'Once';
  if (cadence.kind === 'interval') {
    const minutes = cadence.minutes;
    if (minutes % 1440 === 0) return minutes === 1440 ? 'Daily' : `Every ${minutes / 1440} days`;
    if (minutes % 60 === 0) return minutes === 60 ? 'Hourly' : `Every ${minutes / 60} hours`;
    return minutes === 1 ? 'Every minute' : `Every ${minutes} minutes`;
  }
  const days = sorted(cadence.days);
  const at = `${clockWords(cadence.time)}${zoneOf(cadence) === here ? '' : ` ${zoneOf(cadence)}`}`;
  if (cadence.kind === 'daily' || days.length === 7) return `Daily at ${at}`;
  if (same(days, [1, 2, 3, 4, 5])) return `Weekdays at ${at}`;
  if (same(days, [0, 6])) return `Weekends at ${at}`;
  if (days.length === 1) return `${PLURAL_DAYS[days[0]]} at ${at}`;
  return `${days.map(day => DAY_NAMES[day]).join(', ')} at ${at}`;
}
const running = run => run.status === 'starting' || run.status === 'running';
const completed = task => task.cadence.kind === 'once' && task.paused && !task.nextRunAt && Date.parse(task.cadence.at) <= Date.now();
const ago = iso => { const words = age(iso); return words === 'now' ? 'just now' : `${words} ago`; };
// A run in words: what it came to, when, and its reason; with Important updates, "No update" for a run that said
// nothing worth notifying, and the summary line it gave for one that did.
function runWords(run) {
  if (running(run)) return { text: `Running now, started ${ago(run.startedAt)}` };
  const when = ago(run.endedAt || run.startedAt);
  if (run.status === 'failed') return { text: `Failed ${when}`, reason: run.error };
  if (run.status === 'interrupted') return { text: `Interrupted ${when}`, reason: run.error };
  if (run.notifications === 'important' && run.important === false) return { text: `No update ${when}` };
  return { text: `Completed ${when}`, note: run.notifications === 'important' ? run.notificationMessage || null : null };
}

// Composer-style editor for scheduled tasks: a card whose title is the task's name and whose body is its prompt, with
// a row of menu chips underneath (target chat, project, schedule, model, notification options), then Cancel and Create.
// Each chip uses the app's own menu or a small popover where a choice needs fields (the schedule).
export async function editSchedule(task = null, chat = null) {
  // A task keeps its project and chat unless changed; its project stays selectable, marked unavailable if missing.
  const local = poly.state.projects.filter(project => !project.connection);
  const projects = local.filter(project => project.available || project.id === task?.project);
  if (!projects.length) throw new Error('Add a local project first.');
  const name = el('input', { class: 'schedule-name', required: true, maxLength: 200, value: task?.name || '', placeholder: 'Scheduled task title', autocomplete: 'off', 'aria-label': 'Name' });
  const prompt = el('textarea', { class: 'schedule-prompt', required: true, rows: 8, value: task?.prompt || '', placeholder: 'Describe what the agent should do', 'aria-label': 'Prompt' });
  const values = {
    project: task?.project || chat?.project || poly.state.project?.id || projects[0].id,
    target: task ? task.chatId || '' : chat?.id || '',
    worktree: task?.worktree ?? false,
    notifications: task?.notifications || 'all',
  };
  if (!projects.some(item => item.id === values.project)) values.project = projects[0].id;
  // One choice for where each run goes: a new chat each time, or one chat of the project (`chatId`). The task's own chat
  // (or the chat it is made from) is a choice from the opening; the project's list adds the others when it is read.
  const home = task ? task.project : chat?.project ?? null;
  const ownChat = task ? task.chatId : chat?.id ?? null;
  const ownLabel = (title, archived) => `${title || 'New chat'}${archived ? ' (archived)' : ''}`;
  const ownSummary = ownChat ? shell.chatSummary(ownChat) : null;
  const ownFirst = () => ownLabel(ownSummary?.title ?? chat?.title ?? 'This task’s chat', ownSummary?.archived);
  let chats = ownChat ? [[ownChat, ownFirst()]] : [];
  let chatsFailed = '';
  // A day's time is edited on the clock it is kept by: this Mac's, or a task's own zone where it was set elsewhere.
  const kept = task && (task.cadence.kind === 'daily' || task.cadence.kind === 'weekly') ? task.cadence : null;
  const zone = kept ? zoneOf(kept) : here;
  const cadence = {
    mode: !task ? 'daily' : task.cadence.kind === 'weekly' ? (same(sorted(kept.days), [1, 2, 3, 4, 5]) ? 'weekdays' : 'weekly') : task.cadence.kind,
    time: kept?.time || '09:00',
    days: new Set(kept?.days?.length ? kept.days : [1]),
    minutes: task?.cadence.kind === 'interval' ? task.cadence.minutes : 60,
    at: new Date(task?.cadence.kind === 'once' ? task.cadence.at : Date.now() + 3600_000),
  };
  function cadenceValue() {
    const mode = cadence.mode;
    if (mode === 'once') return { kind: 'once', at: cadence.at.toISOString() };
    if (mode === 'interval') return { kind: 'interval', minutes: cadence.minutes };
    const chosen = mode === 'weekdays' ? [1, 2, 3, 4, 5] : mode === 'weekly' ? sorted(cadence.days) : [];
    const value = { kind: mode === 'daily' ? 'daily' : 'weekly', time: cadence.time, days: chosen, timeZone: zone };
    // Unchanged, the stored schedule goes back as it was, so its next run is kept (`Schedules.save`).
    if (kept && kept.kind === value.kind && kept.time === value.time && same(sorted(kept.days), value.days)) return kept;
    return value;
  }
  const model = el('span', { class: 'schedule-model' });
  let selection = { agent: task?.agent || chat?.selection?.agent || poly.state.settings?.start?.agent || 'claude',
    model: task?.model ?? chat?.selection?.model ?? null, effort: task?.effort ?? chat?.selection?.effort ?? null };
  // An ACP agent's (not Antigravity's) own effort, mode and other picks by selector id (`Selection.options`), as a chat
  // keeps them: the task's, else the chat's, else Settings' defaults for it (Settings › Agents, over New chats start with's).
  const isGenericAcp = id => id !== 'antigravity' && (poly.state.agents || []).find(item => item.id === id)?.kind === 'acp';
  const defaultsFor = id => {
    if (!isGenericAcp(id)) return null;
    const settings = poly.state.settings;
    const options = { ...(settings?.start?.agent === id ? settings.start.options : null), ...settings?.agentDefaults?.[id]?.options };
    return Object.keys(options).length ? options : null;
  };
  const firstOptions = task ? task.options : chat?.selection?.agent === selection.agent ? chat.selection.options : null;
  const seeded = firstOptions && Object.keys(firstOptions).length ? firstOptions : defaultsFor(selection.agent);
  if (isGenericAcp(selection.agent) && seeded) selection.options = { ...seeded };
  // Full access where it is the agent's launch setting (OpenCode's, Kilo's: `AgentInfo.fullLaunch`), in the mode control's
  // menu as in a chat's. A task holds it once the person picks it here (`picked`); until then, as for a task saved before
  // tasks held it, each run keeps the chat's own (`engine.ts` `pick`), and the control shows that: the chat the task is
  // made from, or the chat its runs go to, read now (`readChatFull`); a new chat each run starts without. Nothing the
  // person did not choose is saved, so an edit of anything else leaves the chat's own setting as it was.
  const launchFull = id => isGenericAcp(id) && (poly.state.agents || []).find(item => item.id === id)?.fullLaunch === true;
  let picked = task?.approval ?? null;
  let chatFull = !task && chat?.selection?.approval === 'full';
  const withFull = value => {
    const { approval: _approval, ...rest } = value;
    const on = picked !== null ? picked === 'full' : chatFull;
    return launchFull(value.agent) && on ? { ...rest, approval: 'full' } : rest;
  };
  selection = withFull(selection);
  const control = poly.models.control(model, { value: selection, acpOptions: true, modes: true, full: true, onChange: value => {
    if (value.agent === selection.agent && (value.approval === 'full') !== (selection.approval === 'full')) {
      picked = value.approval === 'full' ? 'full' : 'cli';
    }
    // Another agent starts on its Settings picks where "When switching agents" says Settings defaults, as in a chat.
    const fresh = value.agent !== selection.agent && poly.store.get('switch-defaults', 'settings') !== 'cli' ? defaultsFor(value.agent) : null;
    const next = fresh ? { ...value, options: { ...fresh } } : value;
    selection = withFull(next);
    if (fresh || (selection.approval ?? null) !== (next.approval ?? null)) control.set(selection);
  } });
  const readChatFull = id => {
    if (picked !== null) return;
    const shown = () => {
      const next = withFull(selection);
      if ((next.approval ?? null) === (selection.approval ?? null)) return;
      selection = next;
      control.set(selection);
    };
    if (!id) { chatFull = false; shown(); return; }
    if (chat && id === chat.id && !task) { chatFull = chat.selection?.approval === 'full'; shown(); return; }
    poly.get(`/api/chats/${enc(id)}?limit=1`).then(answer => {
      if (values.target !== id || picked !== null) return;
      chatFull = answer?.chat?.selection?.approval === 'full';
      shown();
    }, error => poly.ui.toast(`Couldn't read that chat's Full access. ${error.message}`));
  };
  const chip = (iconName, label) => el('button', { type: 'button', class: 'schedule-chip', 'aria-haspopup': 'menu' }, iconName ? icon(iconName) : null,
    el('span', { class: 'schedule-chip-label' }, label), icon('chevron-down'));
  const projectChip = chip('folder', '');
  const targetChip = chip(null, '');
  const whereChip = chip('branch', '');
  const whenChip = chip('clock', '');
  const more = el('button', { type: 'button', class: 'icon-btn', title: 'More', 'aria-label': 'More options', 'aria-haspopup': 'menu' }, icon('more'));
  const projectOf = id => local.find(item => item.id === id);
  function paint() {
    const project = projectOf(values.project);
    projectChip.querySelector('.schedule-chip-label').textContent = project ? `${project.name}${project.available ? '' : ' (unavailable)'}` : 'Project';
    projectChip.hidden = projects.length < 2;
    targetChip.querySelector('.schedule-chip-label').textContent = values.target ? (chats.find(([id]) => id === values.target)?.[1] || 'A chat') : 'New chat each run';
    targetChip.title = chatsFailed;
    // A new worktree for each run: only with a new chat each run, in a project that is a repository.
    whereChip.hidden = Boolean(values.target) || !project?.repo;
    if (whereChip.hidden) values.worktree = false;
    whereChip.querySelector('.schedule-chip-label').textContent = values.worktree ? 'New worktree' : 'Local';
    const words = scheduleWords(cadenceValue());
    whenChip.querySelector('.schedule-chip-label').textContent = cadence.mode === 'once' ? `Once, ${cadence.at.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}` : words;
  }
  let ticket = 0;
  const readChats = async () => {
    const mine = ++ticket;
    const own = values.project === home ? ownChat : null;
    try {
      const where = `/api/projects/${enc(values.project)}/chats`;
      const list = await poly.get(where);
      const archived = own && !list.some(item => item.id === own) ? (await poly.get(`${where}?archived=1`)).find(item => item.id === own) : null;
      if (mine !== ticket) return;
      chats = [...list.map(item => [item.id, ownLabel(item.title)]), ...(archived ? [[own, ownLabel(archived.title, true)]] : [])];
      if (own && !chats.some(([id]) => id === own)) chats.push([own, ownFirst()]);
      if (values.target && !chats.some(([id]) => id === values.target)) { values.target = ''; readChatFull(''); }
      chatsFailed = '';
    } catch (error) {
      if (mine !== ticket) return;
      chatsFailed = `Couldn't read this project's chats. ${error.message}`;
    }
    paint();
  };
  projectChip.addEventListener('click', () => poly.ui.menu(projectChip, projects.map(item => ({ label: item.available ? item.name : `${item.name} (unavailable)`,
    checked: item.id === values.project, run: () => {
      values.project = item.id;
      const own = values.project === home ? ownChat : null;
      chats = own ? [[own, ownFirst()]] : [];
      values.target = own || '';
      paint(); void readChats(); readChatFull(values.target);
    } }))));
  targetChip.addEventListener('click', () => poly.ui.menu(targetChip, [{ label: 'New chat each run', checked: !values.target, run: () => { values.target = ''; paint(); readChatFull(''); } },
    ...(chats.length ? ['-'] : []), ...chats.map(([id, label]) => ({ label, checked: id === values.target, run: () => { values.target = id; paint(); readChatFull(id); } }))]));
  whereChip.addEventListener('click', () => poly.ui.menu(whereChip, [{ label: 'Local', checked: !values.worktree, run: () => { values.worktree = false; paint(); } },
    { label: 'New worktree', checked: values.worktree, run: () => { values.worktree = true; paint(); } }]));
  // Notification options: All runs, Failed runs only, Important updates, and None. Important updates opts in to the
  // Scheduled task updates prompt (Settings › Prompts), which asks the agent whether a run is worth reporting; if that
  // prompt is off, the choice is kept and a toast links directly to Settings › Prompts.
  more.addEventListener('click', () => poly.ui.menu(more, [{ heading: 'Notify me of' },
    ...[['all', 'All runs'], ['failed', 'Failed runs only'], ['important', 'Important updates'], ['none', 'None']].map(([value, label]) => ({ label, checked: values.notifications === value,
      run: () => {
        values.notifications = value;
        if (value === 'important' && poly.prompts?.enabled?.('scheduled') === false) {
          poly.ui.toast('Runs say what is important once Scheduled task updates is on.', { action: 'Open Settings', run: () => poly.settings.open('prompts', 'prompt:scheduled') });
        }
      } }))]));
  // The schedule's own popover: how often, then its time, its days, its interval or its date, each shown where it applies.
  const pop = el('div', { class: 'menu schedule-pop', popover: 'auto', role: 'dialog', 'aria-label': 'Schedule' });
  whenChip.popoverTargetElement = pop;
  whenChip.setAttribute('aria-haspopup', 'dialog');
  pop.addEventListener('toggle', event => { if (event.newState === 'open') { drawPop(); poly.ui.place(pop, whenChip); } });
  // Esc closes the schedule and goes no further: the editor around it, and what was written in it, stay.
  pop.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    event.preventDefault(); event.stopPropagation();
    pop.hidePopover(); whenChip.focus();
  });
  const inZone = words => (zone === here ? words : `${words} (${zone})`);
  function drawPop() {
    const modes = el('div', { class: 'segmented', role: 'group', 'aria-label': 'Repeat' }, ...[['daily', 'Daily'], ['weekdays', 'Weekdays'], ['weekly', 'Weekly'], ['interval', 'Every'], ['once', 'Once']]
      .map(([value, label]) => el('button', { type: 'button', 'aria-pressed': String(cadence.mode === value), onclick: () => { cadence.mode = value; drawPop(); paint(); } }, label)));
    const parts = [modes];
    if (['daily', 'weekdays', 'weekly'].includes(cadence.mode)) {
      const time = el('input', { class: 'input', type: 'time', value: cadence.time, 'aria-label': inZone('Time') });
      time.addEventListener('change', () => { if (time.value) { cadence.time = time.value; paint(); } });
      parts.push(el('label', { class: 'field' }, inZone('At'), time));
    }
    if (cadence.mode === 'weekly') parts.push(el('div', { class: 'segmented', role: 'group', 'aria-label': inZone('Days of the week') }, DAY_NAMES.map((word, day) => {
      const node = el('button', { type: 'button', 'aria-pressed': String(cadence.days.has(day)), onclick: () => {
        if (cadence.days.has(day) && cadence.days.size > 1) cadence.days.delete(day); else cadence.days.add(day);
        node.setAttribute('aria-pressed', String(cadence.days.has(day))); paint();
      } }, word.slice(0, 2));
      return node;
    })));
    if (cadence.mode === 'interval') {
      const unitOf = cadence.minutes % 1440 === 0 ? 1440 : cadence.minutes % 60 === 0 ? 60 : 1;
      const every = el('input', { class: 'input', type: 'number', step: 1, value: cadence.minutes / unitOf, 'aria-label': 'Every' });
      const unit = el('div', { class: 'segmented', role: 'group', 'aria-label': 'Unit' }, ...[[1, 'Minutes'], [60, 'Hours'], [1440, 'Days']].map(([value, label]) =>
        el('button', { type: 'button', 'aria-pressed': String(unitOf === value), onclick: () => { cadence.minutes = Math.min(525600, Math.max(1, Math.round(Number(every.value) || 1)) * value); drawPop(); paint(); } }, label)));
      every.addEventListener('change', () => {
        const count = Math.min(525600, Math.max(1, Math.round(Number(every.value) || 1)));
        every.value = String(count);
        cadence.minutes = Math.min(525600, count * unitOf);
        paint();
      });
      parts.push(el('div', { class: 'schedule-every' }, every, unit));
    }
    if (cadence.mode === 'once') {
      const once = el('input', { class: 'input', type: 'datetime-local', 'aria-label': 'Date and time',
        value: new Date(cadence.at.getTime() - cadence.at.getTimezoneOffset() * 60_000).toISOString().slice(0, 16) });
      once.addEventListener('change', () => { if (once.value) { cadence.at = new Date(once.value); paint(); } });
      parts.push(once);
    }
    pop.replaceChildren(...parts);
  }
  paint();
  void readChats();
  readChatFull(values.target);
  const chips = el('div', { class: 'schedule-chips' }, whereChip, projectChip, targetChip, whenChip, model, more, pop);
  try {
    await shell.dialog({ title: task ? 'Edit scheduled task' : 'New scheduled task', className: 'schedule-editor', submit: task ? 'Save' : 'Create',
      body: [name, prompt], extra: chips,
      // The name and the prompt are checked below, in words; the schedule's fields keep their values in `cadence`.
      onOpen: node => { node.querySelector('form').noValidate = true; },
      onSubmit: async () => {
        if (!name.value.trim()) { name.focus(); throw new Error('Name the task.'); }
        if (!prompt.value.trim()) { prompt.focus(); throw new Error('Write what the agent should do.'); }
        const { approval: _approval, ...picks } = selection;
        const input = { name: name.value.trim(), prompt: prompt.value, project: values.project, chatId: values.target || null, worktree: values.worktree,
          ...picks, ...(launchFull(picks.agent) && picked !== null ? { approval: picked } : {}),
          cadence: cadenceValue(), paused: task?.paused ?? false, notifications: values.notifications };
        await poly.post(task ? `/api/schedules/${enc(task.id)}/update` : '/api/schedules', input);
        await refreshSchedules();
        return true;
      } });
  } finally { control.dispose(); }
}

// The Scheduled page (the Codex app's own, `automations.scheduled.*`): one row a task, active ones first then the newest,
// each with its name, its schedule in words, its agent and model, when it runs next, its switch, and its ⋯ menu; under
// it the last run, opening on its earlier runs. Drawn again on each `scheduled` event, which follows every change.
export function mountSchedules(host, leaveSettings) {
  let snapshot = null;
  const failure = el('p', { class: 'setting-error', role: 'alert', hidden: true });
  const list = el('div', { class: 'settings-scheduled' });
  const opened = new Set();
  host.append(failure, list);
  const act = async (row, action) => {
    row.querySelector('.setting-error').hidden = true;
    try { await action(); await refreshSchedules(); }
    catch (error) { const line = row.querySelector('.setting-error'); line.textContent = error.message; line.hidden = false; }
  };
  const openChat = id => { leaveSettings(); return poly.openChat(id, { reveal: true }); };
  function taskRow(task, runs) {
    const active = runs.find(running);
    const last = runs.find(run => !running(run)) || active;
    const done = completed(task);
    const chatOf = task.chatId || runs.find(run => run.chatId)?.chatId || null;
    // Task row layout: the name with its target beside it (project, then chat title, new chat, or new worktree), the
    // schedule and agent/model underneath, and the next run time or status at the right end.
    const chatTitle = task.chatId ? shell.chatSummary(task.chatId)?.title || 'a chat no longer listed' : null;
    const where = [shell.projectById(task.project)?.name, chatTitle || (task.worktree ? 'New worktree each run' : 'New chat each run')].filter(Boolean).join(' · ');
    const agent = [agentName(task.agent), modelName(task.agent, task.model)].join(' · ');
    const error = el('span', { class: 'setting-error', role: 'alert', hidden: true });
    const text = el('div', { class: 'setting-text' }, el('span', { class: 'setting-name' }, task.name, ' ', el('span', { class: 'setting-hint' }, where)),
      el('span', { class: 'setting-hint' }, [scheduleWords(task.cadence), agent].join(' · ')), error);
    const next = active ? 'Running now' : done ? 'Completed' : task.paused ? 'Paused' : task.nextRunAt ? nextRunLabel(new Date(task.nextRunAt)) : '';
    const row = el('div', { class: `setting${last ? ' has-body' : ''}`, dataset: { row: `schedule:${task.id}`, keywords: `scheduled task ${task.prompt}` } });
    const toggle = el('input', { type: 'checkbox', class: 'toggle', role: 'switch', checked: !task.paused, 'aria-label': task.paused ? `Resume ${task.name}` : `Pause ${task.name}` });
    toggle.addEventListener('change', () => act(row, () => poly.post(`/api/schedules/${enc(task.id)}/${toggle.checked ? 'resume' : 'pause'}`, {}))
      .then(() => { toggle.checked = !snapshot.tasks.find(item => item.id === task.id)?.paused; }));
    const more = el('button', { type: 'button', class: 'icon-btn', title: 'More', 'aria-label': `More for ${task.name}`, 'aria-haspopup': 'menu', onclick: () => poly.ui.menu(more, [
      { label: 'Edit…', run: () => act(row, () => editSchedule(task)) },
      { label: 'Run now', disabled: Boolean(active), title: active ? 'This task is running' : null, run: () => act(row, () => poly.post(`/api/schedules/${enc(task.id)}/run`, {})) },
      ...(chatOf ? [{ label: 'Open chat', run: () => openChat(chatOf) }] : []),
      '-',
      { label: 'Delete…', danger: true, run: () => act(row, async () => {
        if (await poly.ui.confirm({ title: `Delete ${task.name}?`, body: 'This will permanently delete the scheduled task and stop future runs. Its chats are kept.', confirm: 'Delete scheduled task', danger: true })) {
          await poly.post(`/api/schedules/${enc(task.id)}/delete`, {});
        }
      }) },
    ]) }, icon('more'));
    row.append(text, el('div', { class: 'setting-control' }, next ? el('span', { class: 'setting-hint', title: task.nextRunAt && !task.paused ? new Date(task.nextRunAt).toLocaleString() : null }, next) : null,
      done ? null : toggle, more));
    if (last) {
      const words = runWords(last);
      const said = [`Last run: ${words.text}`, words.reason ? el('span', { class: 'setting-error' }, ` · ${words.reason}`) : words.note ? ` · ${words.note}` : null];
      const earlier = runs.filter(run => run !== last).slice(0, 20);
      if (!earlier.length) { row.append(el('div', { class: 'setting-body' }, el('div', { class: 'setting-hint' }, ...said))); return row; }
      const details = el('details', { class: 'settings-details', open: opened.has(task.id) }, el('summary', null, ...said), ...earlier.map(run => {
        const shown = runWords(run);
        const line = [shown.text, shown.reason || shown.note].filter(Boolean).join(' · ');
        return run.chatId ? el('button', { type: 'button', class: 'side-row', title: new Date(run.startedAt).toLocaleString(), onclick: () => openChat(run.chatId) }, el('span', { class: 'side-label' }, line))
          : el('div', { class: 'setting-hint' }, line);
      }));
      details.addEventListener('toggle', () => { if (details.open) opened.add(task.id); else opened.delete(task.id); });
      row.append(el('div', { class: 'setting-body' }, details));
    }
    return row;
  }
  // A model by the name the model menu gives it (`model-picker.js` `rowsOf`: the agent's own list, "Default" for none);
  // its id until the list is read. Each agent's list is read once here; the engine keeps it (`listModels`).
  const models = new Map();
  function modelName(agentId, id) {
    if (!id) return 'Default';
    if (!models.has(agentId)) {
      models.set(agentId, []);
      poly.get(`/api/providers/${enc(agentId)}/models`).then(data => { models.set(agentId, Array.isArray(data?.models) ? data.models : []); render(); }, () => {});
    }
    const row = models.get(agentId).find(item => [item.id, item.model, item.value].includes(id));
    const name = row?.displayName || row?.name || id;
    // A maker's model added to Codex by its maker's name too, as the model menu says it (`model-picker.js` `wordsOf`).
    return row?.providerName ? `${row.providerName} / ${name}` : name;
  }
  // Status filter (All, Active, Paused, Completed), shown once there are at least two tasks to distinguish, alongside
  // the New scheduled task button.
  let status = 'all';
  const stateOf = task => (completed(task) ? 'completed' : task.paused ? 'paused' : 'active');
  const add = () => editSchedule().catch(error => { failure.textContent = error.message; failure.hidden = false; });
  function render() {
    if (!snapshot) return;
    failure.textContent = snapshot.error || '';
    failure.hidden = !snapshot.error;
    if (snapshot.tasks.length < 2) status = 'all';
    const tasks = [...snapshot.tasks].filter(task => status === 'all' || stateOf(task) === status)
      .sort((a, b) => Number(a.paused) - Number(b.paused) || String(b.createdAt).localeCompare(String(a.createdAt)));
    const runsOf = id => snapshot.runs.filter(run => run.scheduleId === id).reverse();
    const count = snapshot.tasks.length;
    const filter = count > 1 ? el('div', { class: 'segmented', role: 'group', 'aria-label': 'Show' }, ...[['all', 'All'], ['active', 'Active'], ['paused', 'Paused'], ['completed', 'Completed']]
      .map(([value, label]) => el('button', { type: 'button', 'aria-pressed': String(status === value), onclick: () => { status = value; render(); } }, label))) : null;
    const bar = el('div', { class: 'settings-keys-bar settings-hosts-bar', dataset: { row: 'schedule-add', keywords: 'new add scheduled task automation recurring' } },
      count ? el('span', { class: 'settings-count' }, `${count} ${count === 1 ? 'task' : 'tasks'}`) : null, filter, el('span', { class: 'spacer' }),
      el('button', { type: 'button', class: 'btn btn-primary', onclick: add }, icon('plus'), 'New scheduled task'));
    const empty = count ? (tasks.length ? null : el('p', { class: 'settings-empty' }, 'No tasks here'))
      : el('p', { class: 'settings-empty', title: 'Scheduled tasks run while Poly is open.' }, 'No scheduled tasks yet');
    list.replaceChildren(bar, ...(tasks.length ? [el('div', { class: 'settings-rows' }, ...tasks.map(task => taskRow(task, runsOf(task.id))))] : []), empty || '');
  }
  const off = poly.on('scheduled', value => { snapshot = value; render(); });
  const offError = poly.on('schedule-error', error => { failure.textContent = error.message; failure.hidden = false; });
  void refreshSchedules().catch(error => { failure.textContent = error.message; failure.hidden = false; });
  return () => { off(); offError(); failure.remove(); list.remove(); };
}
