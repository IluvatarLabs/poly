/** Existing head/tail truncation, with each caller retaining its units and omission marker. */
export function boundedText(text: string, max: number, marker: string, unit: 'bytes' | 'characters'): string {
  const size = unit === 'bytes' ? Buffer.byteLength(text) : text.length;
  if (size <= max) return text;
  const room = Math.max(0, max - (unit === 'bytes' ? Buffer.byteLength(marker) : marker.length));
  if (unit === 'bytes') {
    const buffer = Buffer.from(text);
    const head = Math.floor(room * 0.6);
    return buffer.subarray(0, head).toString('utf8').replace(/�+$/, '') + marker
      + buffer.subarray(buffer.length - (room - head)).toString('utf8').replace(/^�+/, '');
  }
  return text.slice(0, Math.ceil(room * 0.6)).replace(/[\uD800-\uDBFF]$/, '') + marker
    + text.slice(text.length - Math.floor(room * 0.4)).replace(/^[\uDC00-\uDFFF]/, '');
}
