import type { Readable } from 'node:stream';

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
