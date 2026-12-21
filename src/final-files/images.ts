// Shared image header signatures; callers retain their own format allowlists and byte limits.
export type WebImageMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';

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

/** Standard web image MIME type (PNG, JPEG, GIF, WebP) from magic bytes, or null. */
export function webImageMime(bytes: Buffer): WebImageMime | null {
  const mime = imageSignature(bytes)?.mime;
  return mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/gif' || mime === 'image/webp' ? mime : null;
}

/** Any recognized image MIME type with payload past its header signature, or null. */
export function imageMime(bytes: Buffer): string | null {
  const type = imageSignature(bytes)?.mime ?? null;
  if ((type === 'image/png' && bytes.length <= 8) || (type === 'image/jpeg' && bytes.length <= 3) || (type === 'image/x-icon' && bytes.length <= 4)) return null;
  return type;
}
