import type { Readable } from 'node:stream';

// The existing remote.ts reader: only LF frames a message. Decode after joining
// pieces so split UTF-8 survives. An unfinished line at EOF is not a message.
export function eachLine(stream: Readable, visit: (line: string) => void): void {
  let pieces: Buffer[] = [];
  stream.on('data', (chunk: Buffer) => {
    let start = 0;
    for (let end = chunk.indexOf(0x0a); end >= 0; end = chunk.indexOf(0x0a, start)) {
      pieces.push(chunk.subarray(start, end));
      const line = Buffer.concat(pieces).toString('utf8');
      pieces = [];
      start = end + 1;
      visit(line);
    }
    if (start < chunk.length) pieces.push(chunk.subarray(start));
  });
}
