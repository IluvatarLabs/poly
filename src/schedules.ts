// Scheduled work owns times and receipts; the engine's existing createChat/deliver path owns every turn.
// Reference: Orca AutomationService.runNow/runDueAutomations; Codex automations.md, Manage scheduled tasks.
import { randomUUID } from 'node:crypto';
import { PolyError } from './contract.ts';
import { readJson, saved, saveJson } from './log.ts';

export type Cadence = { kind: 'once'; at: string } | { kind: 'interval'; minutes: number }
  | { kind: 'daily' | 'weekly'; time: string; days: number[]; timeZone?: string };
export interface ScheduleInput {
  name: string; prompt: string; project: string; chatId: string | null; worktree: boolean;
  agent: string; model: string | null; effort: string | null; cadence: Cadence; paused: boolean;
  notifications: 'all' | 'failed' | 'important' | 'none';
  /** An ACP agent's other picks, its mode and effort among them (`Selection.options`), which each run sends with. */
  options?: Record<string, string>;
  /**
   * Full access, on or off, for an ACP agent whose Full access is its launch setting (`AgentInfo.fullLaunch`: OpenCode's,
   * Kilo's), once the person picks it in the task's mode control as in a chat's; each run sends it as the chat's
   * `approval`. Absent until then, and for any other agent: each run keeps the chat's own.
   */
  approval?: 'full' | 'cli';
}
export interface ScheduledTask extends ScheduleInput { id: string; nextRunAt: string | null; createdAt: string }
/** `important`, for a task with Important updates: whether its run asked to be told of, from the
 *  decision its answer ended with (`scheduledResult`), true where it failed or waited for the person, null where it gave
 *  none; `notificationMessage`, the line it gave for the notification. */
export interface ScheduledRun {
  id: string; scheduleId: string; name: string; chatId: string | null; turn: string | null;
  startedAt: string; endedAt: string | null; trigger: 'scheduled' | 'manual';
  status: 'starting' | 'running' | 'completed' | 'failed' | 'interrupted'; error: string | null;
  notifications: ScheduleInput['notifications'];
  important?: boolean | null; notificationMessage?: string | null;
}
export interface ScheduleSnapshot { tasks: ScheduledTask[]; runs: ScheduledRun[]; error?: string }
type Runtime = {
  validate(input: ScheduleInput): void;
  launch(task: ScheduledTask, run: ScheduledRun, attach: (chatId: string) => void): Promise<{ chatId: string; turn: string }>;
  recover(run: ScheduledRun): Promise<Partial<ScheduledRun>> | Partial<ScheduledRun>;
  changed(): void;
};
const active = (run: ScheduledRun) => run.status === 'starting' || run.status === 'running';
const iso = (time: number) => new Date(time).toISOString();

/**
 * "Important updates" notification mode for scheduled tasks. A run
 * of such a task sends the task's prompt with the user's Scheduled task updates prompt (Settings › Prompts; its skill,
 * `poly-scheduled`, invoked by its command, `src/engine.ts`, `initSchedules`), which asks the answer to end with one
 * block, and notifies only when that block asks for it, or when the run failed or waited for the user. A block
 * parsed like the Codex app's heartbeat block (`app-server-host.js`): the
 * last `<heartbeat>` block's `<decision>` NOTIFY or DONT_NOTIFY, and its `<message>`; an answer that is DONT_NOTIFY alone
 * is quiet. With no block, the run notifies as All runs.
 */
export function scheduledResult(text: string | null): { important: boolean | null; notificationMessage: string | null } {
  if (text === null) return { important: null, notificationMessage: null };
  const plain = text.match(/^<!\[CDATA\[ ([\s\S]*) \]\]>$/)?.[1] ?? text;
  if (plain.trim() === 'DONT_NOTIFY') return { important: false, notificationMessage: null };
  const block = [...plain.matchAll(/<heartbeat>[\s\S]*?<\/heartbeat>/gi)].at(-1)?.[0];
  const decision = block?.match(/<decision>\s*(NOTIFY|DONT_NOTIFY)\s*<\/decision>/i)?.[1]?.toUpperCase();
  // The text from the block's first <message> to the first </message> after it, either tag in any case, trimmed.
  const body = block ?? '', open = body.search(/<message>/i), close = /<\/message>/gi;
  close.lastIndex = open + '<message>'.length;
  const end = open < 0 ? null : close.exec(body);
  const content = end ? body.slice(open + '<message>'.length, end.index).trim() : '';
  const message = content.match(/^<!\[CDATA\[([\s\S]*)\]\]>$/)?.[1]?.trim() ?? content;
  return { important: decision ? decision === 'NOTIFY' : null, notificationMessage: decision && message ? message : null };
}

/**
 * Preserves earlier saved "Important updates" choices for tasks migrated from versions where they were read back as
 * All runs: if a task's newest run carries a `notificationMessage` (only produced by Important updates runs) and no
 * newer run occurred under another setting, restore its notification mode to Important updates.
 */
function recovered(tasks: ScheduledTask[], runs: ScheduledRun[]): ScheduledTask[] {
  return tasks.map(task => {
    if (task.notifications !== 'all') return task;
    const newest = runs.filter(run => run.scheduleId === task.id).sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt)).at(-1);
    // A run made with the current schema keeps its own choice; a legacy run with `notificationMessage` read as All runs restores Important updates.
    return newest && newest.notifications === 'all' && Object.hasOwn(newest, 'notificationMessage') ? { ...task, notifications: 'important' } : task;
  });
}

function validate(input: ScheduleInput): void {
  if (!input || typeof input.name !== 'string' || !input.name.trim() || input.name.length > 200
    || typeof input.prompt !== 'string' || !input.prompt.trim() || input.prompt.length > 200_000
    || typeof input.project !== 'string' || !input.project || typeof input.agent !== 'string' || !input.agent
    || (input.chatId !== null && typeof input.chatId !== 'string') || typeof input.worktree !== 'boolean'
    || typeof input.paused !== 'boolean' || !['all', 'failed', 'important', 'none'].includes(input.notifications)
    || [input.model, input.effort].some(value => value !== null && (typeof value !== 'string' || value.length > 200))
    || (input.options !== undefined && (!input.options || typeof input.options !== 'object' || Array.isArray(input.options) || Object.keys(input.options).length > 50
      || !Object.entries(input.options).every(([id, value]) => id.length <= 200 && typeof value === 'string' && value.length <= 1000)))
    || (input.approval !== undefined && input.approval !== 'full' && input.approval !== 'cli')) throw new PolyError('invalid', 'Invalid scheduled task.');
  const cadence = input.cadence;
  if (!cadence || !['once', 'interval', 'daily', 'weekly'].includes(cadence.kind)) throw new PolyError('invalid', 'Choose a schedule.');
  if (cadence.kind === 'once' && !Number.isFinite(Date.parse(cadence.at))) throw new PolyError('invalid', 'Choose a valid date and time.');
  if (cadence.kind === 'interval' && (!Number.isInteger(cadence.minutes) || cadence.minutes < 1 || cadence.minutes > 525600)) throw new PolyError('invalid', 'Choose an interval from 1 to 525600 minutes.');
  if (cadence.kind === 'daily' || cadence.kind === 'weekly') {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(cadence.time) || !Array.isArray(cadence.days)
      || cadence.days.some(day => !Number.isInteger(day) || day < 0 || day > 6)
      || (cadence.kind === 'weekly' && !cadence.days.length)) throw new PolyError('invalid', 'Choose a time and at least one weekday.');
    if (cadence.timeZone !== undefined) { try { clock(cadence.timeZone); } catch { throw new PolyError('invalid', 'Choose a valid time zone.'); } }
  }
  if (input.chatId && input.worktree) throw new PolyError('invalid', 'An existing chat keeps its current checkout.');
}

// A day's time and weekdays are wall-clock time in the task's time zone. The next run is the first matching time after
// `after` on that zone's clock: convert the target wall-clock time as UTC, then refine twice using the zone's offset at
// that instant (handling DST transitions). A task saved before time zones were stored defaults to UTC.
const clock = (zone: string) => new Intl.DateTimeFormat('sv-SE', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const reads = (zone: Intl.DateTimeFormat, time: number) => Date.parse(`${zone.format(time).replace(' ', 'T')}Z`);
function nextAt(cadence: Cadence, after: number): string | null {
  if (cadence.kind === 'once') return Date.parse(cadence.at) > after ? iso(Date.parse(cadence.at)) : null;
  if (cadence.kind === 'interval') return iso(after + cadence.minutes * 60_000);
  const zone = clock(cadence.timeZone ?? 'UTC');
  const today = Date.parse(`${zone.format(after).slice(0, 10)}T00:00:00Z`);
  for (let count = 0; count < 8; count++) {
    const day = new Date(today + count * 86_400_000);
    const wanted = Date.parse(`${day.toISOString().slice(0, 10)}T${cadence.time}:00Z`);
    let at = wanted;
    for (let pass = 0; pass < 2; pass++) at += wanted - reads(zone, at);
    if (at > after && (cadence.kind === 'daily' || cadence.days.includes(day.getUTCDay()))) return iso(at);
  }
  throw new Error('This schedule has no next occurrence.');
}

export class Schedules {
  private file: string;
  private runtime: Runtime;
  private state: ScheduleSnapshot;
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private failure: string | null = null;
  constructor(file: string, runtime: Runtime) {
    this.file = file;
    this.runtime = runtime;
    const saved = readJson(file) ?? { tasks: [], runs: [] };
    if (!saved || typeof saved !== 'object' || !Array.isArray((saved as ScheduleSnapshot).tasks) || !Array.isArray((saved as ScheduleSnapshot).runs)) throw new Error('The schedules file is invalid.');
    const read = saved as ScheduleSnapshot;
    this.state = { ...read, tasks: recovered(read.tasks, read.runs) };
    for (const task of this.state.tasks) { validate(task); if (!task.id || (task.nextRunAt !== null && !Number.isFinite(Date.parse(task.nextRunAt)))) throw new Error('A stored schedule is invalid.'); }
    for (const run of this.state.runs) if (!run.id || !run.scheduleId || !['starting', 'running', 'completed', 'failed', 'interrupted'].includes(run.status)) throw new Error('A stored scheduled run is invalid.');
  }
  start(): void {
    if (this.stopped || this.timer) return;
    const unfinished = this.state.runs.filter(active);
    const begin = () => {
      if (this.stopped || this.timer) return;
      this.timer = setInterval(() => this.tick(), 60_000).unref();
      this.tick();
    };
    if (!unfinished.length) {
      begin();
      return;
    }
    void (async () => {
      const updates = new Map<string, Partial<ScheduledRun>>();
      for (const run of unfinished) {
        if (this.stopped) return;
        updates.set(run.id, await this.runtime.recover(run));
      }
      if (this.stopped) return;
      this.change(state => {
        for (const run of state.runs.filter(active)) {
          const patch = updates.get(run.id);
          if (patch) Object.assign(run, patch);
        }
      });
      begin();
    })().catch(error => {
      console.error('Poly could not recover scheduled runs:', (error as Error).message);
      begin();
    });
  }
  close(): void { this.stopped = true; clearInterval(this.timer); }
  snapshot(): ScheduleSnapshot { return { ...structuredClone(this.state), ...(this.failure ? { error: this.failure } : {}) }; }
  private change(edit: (state: ScheduleSnapshot) => void): void {
    const next = structuredClone(this.state);
    edit(next);
    saveJson(this.file, next);
    this.state = next;
    this.runtime.changed();
  }
  private task(id: string): ScheduledTask {
    const task = this.state.tasks.find(task => task.id === id);
    if (!task) throw new PolyError('not-found', 'Scheduled task not found.');
    return task;
  }
  save(input: ScheduleInput, id?: string): ScheduledTask {
    validate(input);
    this.runtime.validate(input);
    const before = id ? this.task(id) : null;
    const next = input.paused ? null : before && !before.paused && JSON.stringify(before.cadence) === JSON.stringify(input.cadence)
      ? before.nextRunAt : nextAt(input.cadence, Date.now());
    if (!input.paused && !next) throw new PolyError('invalid', 'Choose a future time for a one-time task.');
    const task = { ...structuredClone(input), id: before?.id ?? randomUUID(), createdAt: before?.createdAt ?? iso(Date.now()), nextRunAt: next };
    this.change(state => { state.tasks = [...state.tasks.filter(item => item.id !== task.id), task]; });
    return structuredClone(task);
  }
  pause(id: string, paused: boolean): void { const task = this.task(id); this.save({ ...task, paused }, id); }
  /** Restore a task removed with its chat (archive, delete) under its own id, so its earlier runs stay its own. */
  restore(task: ScheduledTask): ScheduledTask {
    const { id, createdAt, nextRunAt: _next, ...input } = task;
    validate(input);
    this.runtime.validate(input);
    if (this.state.tasks.some(item => item.id === id)) throw new Error('This scheduled task is there already.');
    const next = input.paused ? null : nextAt(input.cadence, Date.now());
    if (!input.paused && !next) throw new PolyError('invalid', 'Choose a future time for a one-time task.');
    const restored = { ...structuredClone(input), id, createdAt, nextRunAt: next };
    this.change(state => { state.tasks = [...state.tasks, restored]; });
    return structuredClone(restored);
  }
  /** Delete the task and cancel future runs (matching Claude's `CronDelete` and the Codex app's delete):
   *  an in-progress run continues and is kept with
   *  its ending (`finish`), and nothing arms the task again. */
  remove(id: string): void {
    this.task(id);
    this.change(state => { state.tasks = state.tasks.filter(task => task.id !== id); });
  }
  /** A chat's row's task, among all tasks the chat has (a session may keep multiple jobs):
   *  the one that runs next, not paused; else one paused; else the task of its last run. */
  projection(chatId: string): { id: string; nextRunAt: string | null; paused: boolean } | undefined {
    const own = this.state.tasks.filter(task => task.chatId === chatId);
    const next = own.filter(task => !task.paused && task.nextRunAt).sort((a, b) => Date.parse(a.nextRunAt!) - Date.parse(b.nextRunAt!))[0];
    const latest = this.state.runs.findLast(run => run.chatId === chatId);
    const task = next ?? own[0] ?? this.state.tasks.find(task => task.id === latest?.scheduleId);
    return task ? { id: task.id, nextRunAt: task.nextRunAt, paused: task.paused } : undefined;
  }
  runForTurn(chatId: string, turn: string | null): string | undefined {
    return turn ? this.state.runs.find(run => run.chatId === chatId && run.turn === turn)?.id : undefined;
  }
  /** Whether an ended run is to be told of, by its task's own setting, as the page's notice of it is. */
  tells(id: string): boolean {
    const run = this.state.runs.find(run => run.id === id);
    return Boolean(run) && (run!.notifications === 'all' || (run!.notifications === 'failed' && run!.status !== 'completed')
      || (run!.notifications === 'important' && run!.important !== false));
  }
  /** `reply`: the run's answer, read for its decision where the task has Important updates (`scheduledResult`). */
  finish(id: string, status: ScheduledRun['status'], error: string | null, turn?: string, reply: string | null = null): void {
    if (!this.state.runs.some(run => run.id === id && active(run))) return;
    this.change(state => {
      const run = state.runs.find(run => run.id === id)!;
      const result = run.notifications === 'important' ? scheduledResult(reply) : null;
      Object.assign(run, { status, error, ...(turn ? { turn } : {}), endedAt: iso(Date.now()),
        ...(run.notifications === 'important' ? {
          important: status === 'failed' || status === 'interrupted' ? true : result?.important ?? run.important ?? null,
          notificationMessage: result?.notificationMessage ?? null,
        } : {}) });
    });
  }
  /** A run of an Important updates task that waits for the person (an approval, a question) is told of. */
  attention(chatId: string): void {
    if (!this.state.runs.some(run => run.chatId === chatId && active(run) && run.notifications === 'important' && run.important !== true)) return;
    this.change(state => { for (const run of state.runs) if (run.chatId === chatId && active(run) && run.notifications === 'important') run.important = true; });
  }
  /** A run whose turn rotated to a provider's next key (`src/engine.ts` `keyRefused`) follows the Continue, and ends
   *  as that turn does (`completeTurn`). */
  follow(chatId: string, from: string, to: string): void {
    if (!this.state.runs.some(run => run.chatId === chatId && run.turn === from && active(run))) return;
    this.change(state => { for (const run of state.runs) if (run.chatId === chatId && run.turn === from && active(run)) run.turn = to; });
  }
  completeTurn(chatId: string, turn: string, status: ScheduledRun['status'], error: string | null, reply: string | null = null): void {
    const run = this.state.runs.find(run => run.chatId === chatId && run.turn === turn && active(run));
    if (run) this.finish(run.id, status, error, turn, reply);
  }
  async run(id: string, trigger: ScheduledRun['trigger'] = 'manual'): Promise<ScheduledRun> {
    if (this.stopped) throw new Error('Poly is shutting down.');
    const task = structuredClone(this.task(id));
    if (this.state.runs.some(run => run.scheduleId === id && active(run))) throw new PolyError('running', 'This task already has an active run.');
    const run: ScheduledRun = { id: randomUUID(), scheduleId: id, name: task.name, chatId: task.chatId, turn: null, startedAt: iso(Date.now()), endedAt: null,
      trigger, status: 'starting', error: null, notifications: task.notifications };
    this.change(state => {
      state.runs.push(run);
      if (trigger === 'scheduled') {
        const saved = state.tasks.find(item => item.id === id)!;
        saved.nextRunAt = nextAt(saved.cadence, Date.now());
        if (saved.nextRunAt === null) saved.paused = true;
      }
    });
    let launched: { chatId: string; turn: string };
    // On the disk before it launches, so that a crash never runs it twice.
    const unsaved = await saved(this.file);
    if (unsaved) {
      this.finish(run.id, 'failed', unsaved.message);
      throw unsaved;
    }
    try {
      launched = await this.runtime.launch(task, run, chatId => {
        this.change(state => { state.runs.find(item => item.id === run.id)!.chatId = chatId; });
      });
    } catch (error) {
      this.finish(run.id, 'failed', (error as Error).message);
      return structuredClone(this.state.runs.find(item => item.id === run.id)!);
    }
    this.change(state => {
      const stored = state.runs.find(item => item.id === run.id)!;
      Object.assign(stored, launched);
      if (active(stored)) stored.status = 'running';
    });
    return structuredClone(this.state.runs.find(item => item.id === run.id)!);
  }
  private tick(): void {
    if (this.stopped) return;
    const due = this.state.tasks.filter(task => !task.paused && task.nextRunAt && Date.parse(task.nextRunAt) <= Date.now());
    for (const task of due) {
      if (this.stopped) break;
      if (this.state.runs.some(run => run.scheduleId === task.id && active(run))) continue;
      void this.run(task.id, 'scheduled').catch(error => {
        this.failure = `Scheduler stopped: ${(error as Error).message}`;
        this.close();
        this.runtime.changed();
        console.error(this.failure);
      });
    }
  }
}
