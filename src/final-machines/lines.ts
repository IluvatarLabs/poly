import type { Readable } from 'node:stream';

/** What a `LineWriter` writes to: the stream's own `write`, the stream itself, and an optional piece flow-control gate. */
export interface LineSink {
  write(text: string): boolean;
  stream: NodeJS.WritableStream & { writableNeedDrain?: boolean; destroyed?: boolean; writable?: boolean };
  /** Optional flow-control gate checked before dequeuing each piece (small `line()` calls always bypass it). */
  canWritePiece?: () => boolean;
}

/** A large message's next line, and the producer waiting for it to be written (true) or dropped (false). */
interface Waiting {
  dropped: () => boolean;
  text: string;
  onWrite?: () => void;
  written: (taken: boolean) => void;
}

/**
 * The lines of one pipe or socket. Small lines (one-line requests/answers, events, pings, acks, headers) are written
 * at once; the pieces of large messages wait, one line per producer, and take turns, each written only once what the
 * stream already buffers has drained and `canWritePiece` (if given) allows another piece in flight.
 */
export class LineWriter {
  private readonly sink: LineSink;
  private readonly waiting: Waiting[] = [];
  private pumping = false;
  private gone = false;

  constructor(sink: LineSink) {
    this.sink = sink;
    sink.stream.on('drain', () => this.pump());
    const end = () => this.close();
    sink.stream.on('close', end);
    sink.stream.on('error', end);
  }

  /** A line that goes now, ahead of every piece still waiting. */
  line(text: string): void {
    if (!this.closed()) this.sink.write(text);
  }

  /**
   * One large message's next line, after the other waiting lines: resolves once written (true), or dropped
   * (false) when `dropped` says so or the stream has ended. `onWrite` runs synchronously when the line is written.
   */
  piece(text: string, dropped: () => boolean, onWrite?: () => void): Promise<boolean> {
    return new Promise<boolean>(written => {
      if (this.closed() || dropped()) return written(false);
      this.waiting.push({ dropped, text, onWrite, written });
      this.pump();
    });
  }

  /** Marks this writer closed and resolves all waiting pieces with `false`. */
  close(): void {
    this.gone = true;
    for (const item of this.waiting.splice(0)) item.written(false);
  }

  /** Writes waiting lines in turn while the stream takes them without buffering past its high-water mark or flow gate. */
  pump(): void {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.waiting.length) {
        if (this.closed()) return this.close();
        this.pruneDropped();
        if (!this.waiting.length) return;
        if (this.sink.stream.writableNeedDrain) return;
        if (this.sink.canWritePiece && !this.sink.canWritePiece()) return;
        const item = this.waiting.shift()!;
        if (item.dropped()) { item.written(false); continue; }
        try {
          this.sink.write(item.text);
        } catch {
          item.written(false);
          return this.close();
        }
        item.onWrite?.();
        item.written(true);
      }
    } finally {
      this.pumping = false;
    }
  }

  private pruneDropped(): void {
    let keep = 0;
    for (let i = 0; i < this.waiting.length; i += 1) {
      const item = this.waiting[i];
      if (item.dropped()) item.written(false);
      else this.waiting[keep++] = item;
    }
    this.waiting.length = keep;
  }

  private closed(): boolean {
    const { stream } = this.sink;
    return this.gone || stream.destroyed === true || stream.writable === false;
  }
}

// The existing remote.ts reader: only LF frames a message. Decode after joining
// pieces so split UTF-8 survives. An unfinished line at EOF is not a message, unless `last`
// says it is (a JSON-RPC peer's final record may come without its LF). `limit`: a line
// longer than `bytes` without its LF is dropped, the reading stopped and `over` called.
// `stop` ends the reading; `unfinished` is the output not yet ended by an LF.
export function eachLine(
  stream: Readable,
  visit: (line: string) => void,
  { limit, last = false }: { limit?: { bytes: number; over(): void }; last?: boolean } = {},
): { stop(): void; unfinished(): string } {
  let pieces: Buffer[] = [];
  let size = 0;
  let reading = true;
  const tooLong = (bytes: number): boolean => {
    if (!limit || bytes <= limit.bytes) return false;
    reading = false;
    pieces = [];
    limit.over();
    return true;
  };
  const take = (piece: Buffer) => {
    pieces.push(piece);
    const line = Buffer.concat(pieces).toString('utf8');
    pieces = [];
    size = 0;
    visit(line);
  };
  stream.on('data', (chunk: Buffer) => {
    let start = 0;
    for (let end = chunk.indexOf(0x0a); reading && end >= 0; end = chunk.indexOf(0x0a, start)) {
      if (tooLong(size + end - start)) return;
      take(chunk.subarray(start, end));
      start = end + 1;
    }
    if (!reading || start >= chunk.length) return;
    pieces.push(chunk.subarray(start));
    size += chunk.length - start;
    tooLong(size);
  });
  if (last) stream.on('end', () => { if (reading && pieces.length) take(Buffer.alloc(0)); });
  return { stop: () => { reading = false; }, unfinished: () => Buffer.concat(pieces).toString('utf8') };
}
