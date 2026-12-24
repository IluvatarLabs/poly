// The worker of one agent process. The engine forks one when a chat
// needs a new process and talks to it over IPC, in the messages of `src/worker-types.ts`. It runs the agent's adapter,
// chosen by the agent's id (Claude, Codex, or an ACP agent), for as long as the process is wanted: the first
// turn comes with `start`, each further one with `turn`, and the agent can start one by itself. It forwards what happens
// in a turn, reports each turn's start by the agent and each turn's end without exiting, answers the engine's `control`
// requests from the adapter's own, and exits when told to close or when its agent's process ends.
import { randomUUID } from 'node:crypto';
import { classifyError } from './providers.ts';
import { runAcp } from './acp.ts';
import { onAcpFacts } from './acp-client.ts';
import { acpContext } from './context-state.ts';
import { runClaude } from './claude.ts';
import { runCodex } from './codex.ts';
import type {
  AdapterControls, ApprovalAnswer, ChildMessage, EventItem, ParentMessage, ProviderEvent, RunMetadata, TurnInput, WorkerCallbacks, WorkerConfig,
} from './worker-types.ts';

let started = false;
/** Which agent this worker runs, set on `start`. */
let provider = '';
/** A turn is running: from `start`, `turn` or the agent's own start until the adapter says it is over. */
let active = false;
/** The running turn was started by the agent itself, and no prompt of Poly's has joined it. */
let self = false;
let cancelled = false;
let closing = false;
let finished = false;
/**
 * What waits for the user, by request id. `sub`: a sub-agent asks (an approval or a question), whose request outlives
 * the turn that started it (a Codex sub-agent runs on after that turn, and asks after it too), so neither the turn's
 * end nor its Stop answers it; the engine does.
 */
const waiting = new Map<string, { settle: (value: unknown) => void; sub: boolean }>();
let steer: ((text: string, id: string, joined?: boolean, images?: string[], note?: string) => Promise<void>) | null = null;
/**
 * Notes whose `steer-result` has not been sent yet, and the ids the agent took meanwhile: a Codex `userMessage` item can
 * come before `turn/steer` answers, and the engine reads `taken` only for a note it was told it holds.
 */
const unanswered = new Set<string>();
let heldTaken: string[] = [];
/** What the engine can ask the live adapter for; null while it can take none. */
let controls: AdapterControls | null = null;
/** Settles once the adapter first takes what the engine asks, or has ended without. */
let opened!: () => void;
const opening = new Promise<void>(resolve => { opened = resolve; });
/** What the adapter does the moment Stop arrives for the running turn, so that none wakes on a timer to ask. */
let onStop: (() => void) | null = null;
/**
 * The adapter waits here, between turns, for the next turn's prompt and settings, or null to end. A turn the agent starts
 * by itself leaves it waiting, so `close` still reaches the adapter then; a `turn` that comes meanwhile joins that turn
 * instead.
 */
let next: ((turn: TurnInput | null) => void) | null = null;
// Latency tracking: the first event forwarded after the session is ready, other than the session's own start signal.
let sessionReady = false;
let firstEventSent = false;

/** Coalescing window for consecutive streaming text/thought chunks before IPC send (one 60 fps frame). */
const CHUNK_COALESCE_MS = 16;
/** Flush buffered streaming chunks early once they reach this size so memory stays bounded. */
const CHUNK_MAX_CHARS = 65_536;

interface BufferedChunk {
  key: string;
  text: string;
  make: (text: string) => ProviderEvent;
}
let pendingChunk: BufferedChunk | null = null;
let chunkTimer: NodeJS.Timeout | null = null;

const sendRaw = (value: ChildMessage) => {
  if (process.connected) process.send?.(value);
};

/** Flushes any buffered streaming text/thought chunk immediately so event and control ordering is 100% preserved. */
const flushChunks = () => {
  if (chunkTimer) {
    clearTimeout(chunkTimer);
    chunkTimer = null;
  }
  const chunk = pendingChunk;
  if (!chunk) return;
  pendingChunk = null;
  sendRaw({ type: 'event', event: chunk.make(chunk.text) });
};

/** Extracts a coalescable streaming text/thought chunk descriptor, or null for any event that must pass through immediately. */
function coalescableChunk(event: ProviderEvent): BufferedChunk | null {
  if (event.type === 'acp' && !event.sub && event.result === undefined && !event.replyEnded && !event.unresumable) {
    const item = event.item as Record<string, unknown> | undefined;
    const kind = item?.sessionUpdate;
    const content = item?.content as { type?: unknown; text?: unknown } | undefined;
    // Two messages' words are never put together (`messageId`).
    if ((kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') && content?.type === 'text' && typeof content.text === 'string') {
      return {
        key: `acp:${event.session_id ?? ''}:${kind}:${item?.messageId ?? ''}`,
        text: content.text,
        make: text => ({ ...event, item: { ...item, content: { ...content, text } } as unknown as EventItem }),
      };
    }
    return null;
  }
  if (event.type === 'relay.delta' && !event.sub && typeof event.text === 'string') {
    return {
      key: `relay.delta:${String(event.id ?? 'reply')}`,
      text: event.text,
      make: text => ({ ...event, text }),
    };
  }
  if (event.type === 'item.delta' && typeof event.delta === 'string') {
    return {
      key: `item.delta:${event.sub ?? ''}:${String(event.id ?? '')}`,
      text: event.delta,
      make: text => ({ ...event, delta: text }),
    };
  }
  if (event.type === 'stream_event' && !event.sub && !event.parent_tool_use_id && !event.agent_id && event.event?.type === 'content_block_delta') {
    const delta = event.event.delta;
    if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
      return {
        key: 'claude:text_delta',
        text: delta.text,
        make: text => ({ ...event, event: { ...event.event, delta: { ...delta, text } } }),
      };
    }
    if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string') {
      return {
        key: 'claude:thinking_delta',
        text: delta.thinking,
        make: text => ({ ...event, event: { ...event.event, delta: { ...delta, thinking: text } } }),
      };
    }
  }
  return null;
}

const send = (value: ChildMessage) => {
  flushChunks();
  sendRaw(value);
};
// Resolves once written. IPC writes finish in order, so every earlier message is written too.
const sendLast = (value: ChildMessage) => new Promise<void>(resolve => {
  flushChunks();
  if (process.connected && process.send) process.send(value, () => resolve());
  else resolve();
});
const reported = (error: Error & { category?: string }) => ({ message: error.message, category: error.category || classifyError(error) });
// What the running turn still has waiting for the user is answered: approvals as denied, questions as skipped. A
// sub-agent's request is not the turn's, and stays for the user.
const release = () => {
  for (const [id, entry] of waiting) {
    if (entry.sub) continue;
    waiting.delete(id);
    entry.settle(undefined);
  }
};
const answerOf = (value: unknown): ApprovalAnswer =>
  value && typeof value === 'object' && typeof (value as ApprovalAnswer).allow === 'boolean' ? value as ApprovalAnswer : { allow: false };
// Gives the running turn a note from the user, at once, under the engine's id for it, or, `joined`, a turn's own prompt
// under an id of the worker's, with its images as its CLI takes them and its note apart (`WorkerConfig.note`); resolves with why it could not, or null.
const note = async (text: string, id: string, joined = false, images: string[] = [], apart?: string): Promise<string | null> => {
  try {
    if (!steer || cancelled) return 'This run cannot take more input now.';
    await steer(text, id, joined, images, apart);
    return null;
  } catch (failure) {
    return (failure as Error).message;
  }
};
// The engine's request of the live adapter (`AdapterControls`), by its `op`.
const control = (handlers: AdapterControls, message: Extract<ParentMessage, { type: 'control' }>): Promise<unknown> => {
  switch (message.op) {
    case 'review-hooks':
      if (!handlers.reviewHooks) throw new Error('This agent has no hook approval interface.');
      return handlers.reviewHooks(message.value ? JSON.parse(message.value) : undefined);
    case 'reload-hooks':
      if (!handlers.reloadHooks) throw new Error('This agent cannot reload hook approvals.');
      return handlers.reloadHooks(message.ids ?? []);
    case 'message-subagent':
      if (!handlers.messageSubagent) throw new Error('This agent has no direct sub-agent messaging interface.');
      return handlers.messageSubagent(message.arg || '', message.value || '', message.images);
    case 'remote-control':
      if (!handlers.remoteControl) throw new Error('Remote Control is Claude Code\'s.');
      return handlers.remoteControl(message.value === 'on');
    case 'approve-denied':
      if (!handlers.approveDenied) throw new Error('This agent has no automatic-review retry.');
      return handlers.approveDenied(JSON.parse(message.value || '{}'), message.sub);
    case 'compose-goal':
      if (!handlers.composeGoal) throw new Error('This agent has no native goal mode.');
      return handlers.composeGoal(JSON.parse(message.arg || '{}'));
    case 'memory-mode':
      if (!handlers.memoryMode) throw new Error('Memories are Codex’s.');
      return handlers.memoryMode(message.value === 'enabled' ? 'enabled' : 'disabled');
    case 'set-name':
      if (!handlers.setName) throw new Error('This agent names its session by no request of its process.');
      return handlers.setName(message.arg ?? '', message.value ?? '');
    case 'stop-task': return handlers.stopTask(message.arg ?? '');
    case 'stop-all': return handlers.stopAll({ ...(message.sub ? { sub: message.sub } : {}), ...(message.agents ? { agents: true } : {}) });
    case 'task-output': return handlers.taskOutput(message.arg ?? '');
    case 'subagent': return handlers.subagent(message.arg ?? '');
    case 'set-option': return handlers.setOption(message.arg ?? '', message.value ?? '');
    // An ACP agent's picks made while it works, applied at once.
    case 'set-selection': {
      if (!handlers.setSelection) throw new Error('This agent takes its settings with its next turn.');
      return handlers.setSelection(JSON.parse(message.value ?? '{}') as Partial<TurnInput>);
    }
    // Apply a permission choice to the live session at once.
    case 'set-mode': {
      if (!handlers.setMode) throw new Error('This agent takes its permissions with its next turn.');
      const turn = JSON.parse(message.value ?? '{}') as Pick<TurnInput, 'mode' | 'approvalPolicy' | 'plan'>;
      return handlers.setMode(turn);
    }
    // The session's MCP servers now, and one reconnected by its name, as the CLI's own calls answer.
    case 'mcp-status': return handlers.mcpStatus();
    case 'mcp-reconnect': return handlers.reconnectMcp(message.arg ?? '').then(() => ({}));
    // Waiting notes the agent dropped, by their ids.
    case 'take-back': return handlers.takeBack(Array.isArray(message.ids) ? message.ids.map(String) : []);
    // Send now: the waiting message the agent is asked to take at once, by its id.
    case 'send-now': return handlers.sendNow(Array.isArray(message.ids) ? String(message.ids[0] ?? '') : '');
    // Claude Code's own file rewind at a checkpoint of a session, and its session's name.
    case 'rewind-files': {
      if (!handlers.rewindFiles) throw new Error('Only Claude Code rewinds its own files.');
      const asked = JSON.parse(message.value ?? '{}') as { session?: unknown; dryRun?: unknown };
      return handlers.rewindFiles(String(asked.session ?? ''), message.arg ?? '', asked.dryRun === true);
    }
    case 'rewind':
      if (!handlers.rewind) throw new Error('This agent takes its conversation back only as it starts.');
      return handlers.rewind(message.arg ?? '', JSON.parse(message.value ?? '[]') as { prompt: string | null; answered: boolean }[]);
    case 'rename':
      if (!handlers.renameSession) throw new Error('Only Claude Code names its session this way.');
      return handlers.renameSession(message.arg ?? '', message.value ?? '');
  }
};

// What an ACP agent's `initialize` says of it goes to the engine, which keeps it for the agent's row (`AgentInfo`).
onAcpFacts((agent, facts) => send({ type: 'facts', agent, facts }));

// A parent that goes away takes the process's whole group with it.
process.on('disconnect', () => {
  if (!finished) {
    try { process.kill(-process.pid, 'SIGTERM'); } catch { /* Already gone. */ }
  }
  process.exit(finished ? process.exitCode || 0 : 1);
});

// A running turn's events reach the engine. Between turns only a sub-agent's do: it runs on after the turn that started
// it, and its steps are recorded when they come.
const forwardEvent = (event: ProviderEvent) => {
  if (!active) {
    if (event.sub) send({ type: 'event', event, idle: true });
    // An ACP agent's context reading between turns (pi-acp sends one after a compaction, goose and Hermes at a session's
    // start) is the session's state, for the meter.
    const update = event.type === 'acp' ? event.item as { sessionUpdate?: unknown; used?: unknown; size?: unknown; cost?: unknown } | undefined : undefined;
    if (update?.sessionUpdate === 'usage_update') {
      const { context, spend } = acpContext(update);
      if (context) send({ type: 'context', context, spend });
    }
    return;
  }
  const startSignal = event.type === 'thread.started' || (event.type === 'system' && event.subtype === 'init');
  if (sessionReady && !firstEventSent && !startSignal) {
    firstEventSent = true;
    send({ type: 'metadata', metadata: { firstEventAt: new Date().toISOString() } });
  }
  const chunk = coalescableChunk(event);
  if (chunk) {
    if (pendingChunk && pendingChunk.key === chunk.key) {
      pendingChunk.text += chunk.text;
      if (pendingChunk.text.length >= CHUNK_MAX_CHARS) flushChunks();
    } else {
      flushChunks();
      pendingChunk = chunk;
      chunkTimer = setTimeout(flushChunks, CHUNK_COALESCE_MS);
      chunkTimer.unref();
    }
    return;
  }
  send({ type: 'event', event });
};

const forwardMetadata = (metadata: RunMetadata) => {
  if (!active) return;
  if (metadata.sessionReadyAt) sessionReady = true;
  send({ type: 'metadata', metadata });
};

function autonomousEnded(failure: Error | null): void {
  active = false; cancelled = false; release();
  send({ type: 'turn-end', self, failure: failure ? reported(failure) : null });
}
function waitTurn(): Promise<TurnInput | null> {
  active = false;
  return new Promise(resolve => {
    if (closing) resolve(null);
    else next = resolve;
  });
}

async function runProcess(config: WorkerConfig): Promise<void> {
  const callbacks: WorkerCallbacks = {
    autonomousEnded,
    event: forwardEvent,
    metadata: forwardMetadata,
    cancelled: () => cancelled,
    stopped: handler => { onStop = handler; },
    // Between turns no one is asked and nothing is answered in the user's name. Work the CLI starts by itself is a turn
    // (`turnStarted`): the engine shows what it asks, except in a process it is ending, where no one answers. A
    // sub-agent's request is put to the user between turns too.
    approval: request => new Promise<ApprovalAnswer>(resolve => {
      if (!active && !request.sub) return;
      const id = String(request.id);
      waiting.set(id, { settle: value => resolve(answerOf(value)), sub: Boolean(request.sub) });
      send({ type: 'approval', request: { ...request, id }, ...(active ? {} : { idle: true as const }) });
    }),
    // On cancel, pending questions resolve as skipped, just as pending approvals resolve as denied. A sub-agent's question
    // is put to the user between turns too, as its approval is.
    question: request => new Promise<string[][] | null>(resolve => {
      if (!active && !request.sub) return;
      const id = String(request.id);
      waiting.set(id, { settle: value => resolve(Array.isArray(value) ? value as string[][] : null), sub: Boolean(request.sub) });
      send({ type: 'question', request: { ...request, id }, ...(active ? {} : { idle: true as const }) });
    }),
    // The engine shows whether a note can join the turn now, so each change is reported.
    steerable: handler => {
      steer = handler;
      send({ type: 'steerable', value: Boolean(handler) });
    },
    // No turn is active, and the adapter waits for the next prompt, from one step on: a later `turn` starts its own turn.
    turnEnded: failure => {
      autonomousEnded(failure);
      return waitTurn();
    },
    // Reported before anything of that turn, so the engine can take it as a turn before its first event. A turn of
    // Poly's whose prompt waits while the adapter gives the CLI a change is running already: the work joins it.
    turnStarted: () => {
      if (active) return;
      active = true;
      self = true;
      send({ type: 'turn-start' });
    },
    // What the agent reports of its session is passed on whenever it comes, between turns too (`ChildMessage`),
    // including its MCP servers and whether it accepted the project's other folders.
    tasks: list => send({ type: 'tasks', list }),
    controls: handlers => { controls = handlers; opened(); },
    mode: mode => send({ type: 'mode', mode }),
    holds: (choice, mode, taken) => send({ type: 'holds', choice, mode, taken }),
    refused: () => send({ type: 'refused' }),
    selectors: (list, opened) => send({ type: 'selectors', list, ...(opened ? { opened: true as const } : {}) }),
    usage: reading => send({ type: 'usage', reading }),
    title: text => send({ type: 'title', text }),
    scheduled: count => send({ type: 'scheduled', count }),
    mcp: list => send({ type: 'mcp', list }),
    folders: taken => send({ type: 'folders', taken }),
    server: report => send({ type: 'server', report }),
    folder: folder => send({ type: 'folder', folder }),
    remote: remote => send({ type: 'remote', remote }),
    waitTurn,
    commands: list => send({ type: 'commands', list }),
    // An id whose `steer-result` is still to go waits for it (`unanswered`).
    taken: ids => {
      const ready = ids.filter(id => !unanswered.has(id));
      heldTaken.push(...ids.filter(id => unanswered.has(id)));
      if (ready.length) send({ type: 'taken', ids: ready });
    },
  };
  const run = config.provider === 'claude' ? runClaude : config.provider === 'codex' ? runCodex : runAcp;
  try {
    await run(config, callbacks);
    await sendLast({ type: 'adapter-complete' });
  } catch (error) {
    // With no turn running, the adapter's end is the process ending, not a failure of any turn. One case: the SDK
    // reports the input closing after an interrupted turn as that turn's error result.
    if (active) await sendLast({ type: 'failure', ...reported(error as Error & { category?: string }) });
    process.exitCode = active ? 1 : 0;
  } finally {
    finished = true;
    controls = null;
    opened();
    onStop = null;
    process.disconnect?.();
  }
}

process.on('message', async (message: ParentMessage) => {
  switch (message.type) {
    case 'approval-result':
    case 'question-result': {
      const entry = waiting.get(message.id);
      waiting.delete(message.id);
      entry?.settle(message.type === 'approval-result' ? message.answer : message.answers);
      return;
    }
    case 'steer': {
      const id = String(message.id);
      unanswered.add(id);
      const error = await note(String(message.text), id, false, Array.isArray(message.images) ? message.images.map(String) : []);
      send({ type: 'steer-result', id, ok: !error, error });
      unanswered.delete(id);
      const ready = heldTaken.filter(each => !unanswered.has(each));
      heldTaken = heldTaken.filter(each => unanswered.has(each));
      const kept = error ? ready.filter(each => each !== id) : ready;
      if (kept.length) send({ type: 'taken', ids: kept });
      return;
    }
    case 'control': {
      // Between turns too: background work and sub-agents outlive a turn, and an ACP agent's selector can be set at any
      // time. Each answer carries the CLI's own words when it refuses (`AdapterControls`).
      try {
        // A permission choice made while Claude Code is still starting is given to it as it opens, before its first request.
        if (message.op === 'set-mode' && provider === 'claude') await opening;
        if (!controls) throw new Error('This agent\'s process cannot take that request now.');
        const value = await control(controls, message);
        send({ type: 'control-result', id: message.id, ok: true, ...(value === undefined ? {} : { value }) });
      } catch (error) {
        send({ type: 'control-result', id: message.id, ok: false, error: (error as Error).message });
      }
      return;
    }
    case 'cancel':
      // A Stop that arrives after the turn ended has nothing to stop.
      if (!active) return;
      cancelled = true;
      onStop?.();
      release();
      return;
    case 'turn': {
      // The engine gives a turn only to a process that has reported the end of its last one. A turn the agent started by
      // itself in the same moment is the user's from now on: the prompt joins it as a note.
      const wasSelf = self;
      const acpTakeover = wasSelf && Boolean(next) && provider !== 'claude' && provider !== 'codex';
      if (active) {
        // For Claude and Codex, clear `self` before awaiting `note()` so an in-flight turn-end closes the user's turn.
        // For ACP autonomous turns that support fallback takeover, keep `self = true` during `note()` so any mid-steer
        // `autonomousEnded` still emits `self: true` (ignored by `engine.ts`) while the takeover runs cleanly.
        if (!acpTakeover) self = false;
        // Its message's record is the turn's, written already: the id is the worker's own, no `taken` the engine holds
        // names it, and the adapter never withdraws it (`joined`).
        const error = await note(String(message.turn.prompt), randomUUID(), true, message.turn.images ?? [], message.turn.note);
        if (!error) {
          self = false;
          if (acpTakeover && !active) send({ type: 'turn-end', self: false, failure: null });
          return;
        }
        // For an ACP agent whose autonomous turn cannot be steered (no `_session/steering`, or already finished and only
        // settling), hand the user's turn directly to the waiting adapter loop instead of dropping or failing it.
        if (acpTakeover && next) {
          const resolve = next;
          next = null;
          active = true;
          self = false;
          cancelled = false;
          release();
          resolve(message.turn);
          return;
        }
        self = false;
        send({ type: 'failure', ...reported(new Error(error)) });
        return;
      }
      self = false;
      const resolve = next;
      if (!resolve) return;
      next = null;
      active = true;
      cancelled = false;
      resolve(message.turn);
      return;
    }
    case 'close': {
      closing = true;
      const resolve = next;
      next = null;
      resolve?.(null);
      return;
    }
    case 'start':
      if (started) return;
      started = true;
      provider = message.config.provider;
      active = true;
      await runProcess(message.config);
  }
});

// A worker that is never told to start exits by itself.
setTimeout(() => { if (!started) process.exit(1); }, 10_000).unref();
