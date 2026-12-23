// One JSON-RPC process over its stdio, one message a line and nothing else on its output, as Codex's app-server and every
// ACP agent speak it (`src/codex.ts` `CodexClient`, `src/acp.ts` `AcpClient`): Poly's requests and their answers, the
// process's other messages passed on, and its end. What each client says, how it tells an answer from the process's own
// messages, and how it ends its process are its own (the abstract members, `send`, `close`).
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { eachLine } from './final-machines/lines.ts';

export interface RpcError { code?: number; message?: string; data?: unknown }
export interface RpcMessage { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: RpcError }
interface Pending { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout | undefined }

/** Maximum pre-newline stdout frame size (64 MiB) before failing cleanly to avoid OOMing the worker. */
const MAX_FRAME_BYTES = 64 * 1024 * 1024;
/** Grace period after child `exit` to drain pipes before forcing teardown when a descendant holds FDs open. */
const EXIT_DRAIN_MS = 1_500;

export abstract class JsonRpcStdioClient extends EventEmitter {
  child!: ChildProcessWithoutNullStreams;
  pending = new Map<number, Pending>();
  counter = 0;
  closed = false;
  /** The last 16 KB the process wrote on its error stream (an ACP agent's other output lines too, `AcpClient`). */
  heard = '';
  /** How long a request waits for its answer unless it names its own; null for none. */
  protected timeout: number | null = 20_000;
  /** A process being replaced (an ACP agent's restart at `initialize`), whose output and end are no longer heard. */
  protected retiring: ChildProcessWithoutNullStreams | null = null;
  /** Clears the current process's post-`exit` drain timer. */
  protected clearDrain: (() => void) | null = null;
  /** The current process's output, read a line at a time. */
  private output: ReturnType<typeof eachLine> | null = null;

  /** Its own words: who sent an oversized frame, a request after the end, a request not answered in `ms`. */
  protected abstract readonly says: { who: string; closed: string; timedOut(method: string, ms: number): string };
  /** Whether a message answers one of Poly's requests. */
  protected abstract isReply(message: RpcMessage): boolean;
  /** Any other message from the process: its notification or its request. */
  protected abstract heardMessage(message: RpcMessage): void;
  /** The error for a request the process refused. */
  protected abstract refused(error: RpcError): Error;
  /** The error that ends the connection at a line that is not JSON; null where the line is passed by. */
  protected abstract notMessage(line: string, error: Error): Error | null;
  /** The error that ends the connection where the process ends. */
  protected abstract exitError(code: number | null, signal: NodeJS.Signals | null): Error;
  /** Ends the process. */
  abstract close(): void;

  /** Takes `child` as the connection's process: from now only its output, error stream and end are heard. */
  protected attach(child: ChildProcessWithoutNullStreams): void {
    this.clearDrain?.();
    this.child = child;
    this.heard = '';
    const current = () => this.child === child && this.retiring !== child;
    // The last 16 KB, as Zed keeps an agent's stderr to show when its start fails (`crates/agent_servers/src/acp/transport.rs:120-136`).
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => { if (current()) this.hear(chunk); });
    let exitDrain: NodeJS.Timeout | null = null;
    const clearExitDrain = () => {
      if (exitDrain) { clearTimeout(exitDrain); exitDrain = null; }
    };
    this.clearDrain = clearExitDrain;
    const end = (error: Error) => {
      clearExitDrain();
      if (this.closed || !current()) return;
      this.closed = true;
      this.output?.stop();
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(error);
      }
      this.pending.clear();
      this.emit('closed', error);
    };
    const receive = (line: string) => {
      if (this.closed || !current()) return;
      let message: RpcMessage;
      try {
        message = JSON.parse(line);
      } catch (error) {
        const failure = this.notMessage(line, error as Error);
        if (!failure) return;
        this.close();
        end(failure);
        return;
      }
      if (!this.isReply(message)) {
        this.heardMessage(message);
        return;
      }
      const waiting = this.pending.get(Number(message.id));
      if (!waiting) return;
      clearTimeout(waiting.timer);
      this.pending.delete(Number(message.id));
      if (message.error) waiting.reject(this.refused(message.error));
      else waiting.resolve(message.result);
    };
    // Only LF ends a frame: U+2028 and U+2029 are valid inside JSON strings, such as a pasted prompt. A complete final
    // record without LF is kept; a truncated one fails as invalid.
    this.output = eachLine(child.stdout, receive, {
      last: true,
      limit: {
        bytes: MAX_FRAME_BYTES,
        over: () => {
          if (this.closed || !current()) return;
          this.close();
          end(new Error(`${this.says.who} sent an oversized stdout frame exceeding ${MAX_FRAME_BYTES / (1024 * 1024)} MiB without a newline.`));
          child.stdout.destroy();
          child.stderr.destroy();
        },
      },
    });
    child.on('error', end);
    child.on('exit', (code, signal) => {
      if (this.closed || !current() || exitDrain) return;
      exitDrain = setTimeout(() => {
        exitDrain = null;
        if (this.closed || !current()) return;
        end(this.exitError(code, signal));
        child.stdout.destroy();
        child.stderr.destroy();
      }, EXIT_DRAIN_MS);
      exitDrain.unref?.();
    });
    child.on('close', (code, signal) => {
      clearExitDrain();
      end(this.exitError(code, signal));
    });
    child.stdin.on('error', () => {});
  }

  send(message: Record<string, unknown>): void {
    if (!this.closed) this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  /** A request; `timeout` null waits as long as the process works, as a turn does. */
  request<T = unknown>(method: string, params: unknown = {}, timeout: number | null = this.timeout): Promise<T> {
    if (this.closed) return Promise.reject(new Error(this.says.closed));
    const id = ++this.counter;
    return new Promise<T>((resolve, reject) => {
      const timer = timeout === null ? undefined : setTimeout(() => {
        this.pending.delete(id);
        reject(Object.assign(new Error(this.says.timedOut(method, timeout)), { timedOut: true }));
      }, timeout);
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
      this.send({ id, method, params });
    });
  }

  /** Keeps what the process said, its last 16 KB (`heard`). */
  protected hear(text: string): void {
    this.heard = (this.heard + text).slice(-16_000);
  }

  /** What the process left on its output without a line feed: a question it waits on has none. */
  protected unfinished(): string {
    return this.output?.unfinished() ?? '';
  }
}
