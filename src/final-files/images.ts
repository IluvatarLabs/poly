// Shared signatures; callers retain their own format allowlists and byte limits.
export function imageSignature(bytes: Buffer): { extension: string; mime: string } | null {
  const head = bytes.subarray(0, 12).toString('latin1');
  if (head.startsWith('\x89PNG\r\n\x1a\n')) return { extension: 'png', mime: 'image/png' };
  if (head.startsWith('\xff\xd8\xff')) return { extension: 'jpg', mime: 'image/jpeg' };
  if (/^GIF8[79]a/.test(head)) return { extension: 'gif', mime: 'image/gif' };
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return { extension: 'webp', mime: 'image/webp' };
  if (head.startsWith('BM')) return { extension: 'bmp', mime: 'image/bmp' };
  if (head.startsWith('\x00\x00\x01\x00')) return { extension: 'ico', mime: 'image/x-icon' };
  if (head.slice(4).startsWith('ftypavi')) return { extension: 'avif', mime: 'image/avif' };
  return null;
}
