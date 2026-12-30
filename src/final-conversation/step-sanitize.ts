// Media and raw-base64 sanitization for step outputs (live streaming, disk writes, legacy reads, and streamed log copies).
// Uses O(N) character scans only (zero unbounded regexes) and never truncates real text, reasoning, code, or diffs.
import fs from 'node:fs';
import { onDisk, scanLogAsync } from '../log.ts';

const MIN_BASE64_LEN = 1024;
const MIN_RAW_BASE64_LEN = 2048;
const STEP_LINE_FAST_BYTES = 4096;
const STREAM_BUFFER = 256 * 1024;
const NEWLINE = Buffer.from('\n');

const MAGIC_PREFIXES: readonly [string, string][] = [
  ['/9j/', 'image/jpeg'],
  ['iVBORw0KGgo', 'image/png'],
  ['R0lGOD', 'image/gif'],
  ['UklGR', 'image/webp'],
  ['JVBERi0', 'application/pdf'],
  ['UEsDB', 'application/zip'],
  ['H4sI', 'application/gzip'],
];

function isBase64PayloadCode(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
    || (code >= 48 && code <= 57) || code === 43 || code === 47 || code === 61;
}

function isBase64Char(code: number): boolean {
  return isBase64PayloadCode(code) || code === 10 || code === 13;
}

function matchAsciiLower(text: string, pos: number, needle: string): boolean {
  if (pos < 0 || pos + needle.length > text.length) return false;
  for (let i = 0; i < needle.length; i++) {
    let c = text.charCodeAt(pos + i);
    if (c >= 65 && c <= 90) c += 32;
    if (c !== needle.charCodeAt(i)) return false;
  }
  return true;
}

function isInvalidMimeCode(code: number): boolean {
  return code <= 32 || code === 34 || code === 39 || code === 44 || code === 59
    || code === 60 || code === 62 || code === 92 || code === 96;
}

function formatMediaBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function detectBase64Mime(text: string, start = 0, end = text.length): string | null {
  let head = '';
  for (let i = start; i < end && head.length < 11; i++) {
    const c = text.charCodeAt(i);
    if (c === 10 || c === 13 || c === 32 || c === 9) continue;
    head += text[i];
  }
  for (const [prefix, mime] of MAGIC_PREFIXES) {
    if (head.startsWith(prefix)) return mime;
  }
  return null;
}

function base64ByteLength(data: string): number {
  let nonWs = 0;
  let pad = 0;
  for (let i = 0; i < data.length; i++) {
    const c = data.charCodeAt(i);
    if (c === 32 || c === 9 || c === 10 || c === 13) continue;
    nonWs += 1;
    pad = c === 61 ? pad + 1 : 0;
  }
  return Math.max(0, Math.floor((nonWs * 3) / 4) - Math.min(pad, 2));
}

/** Returns decoded byte length if `text` is >= `min` base64 chars, else null (O(N), zero regex stack). `strict`: padded at its end alone, on one line or wrapped at one width of up to 128. */
function base64PayloadBytes(text: string, min = MIN_BASE64_LEN, strict = false): number | null {
  if (text.length < min) return null;
  let nonWs = 0;
  let pad = 0;
  let width = 0;
  let line = 0;
  let last = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (!isBase64Char(c)) return null;
    if (c === 10 || c === 13) {
      if (line) last = width > 0 && line !== width;
      width ||= line;
      line = 0;
      continue;
    }
    if (strict && (last || (pad && c !== 61) || (width && (width > 128 || line === width)))) return null;
    nonWs += 1;
    line += 1;
    pad = c === 61 ? pad + 1 : 0;
  }
  if (nonWs < min || (strict && pad > 2)) return null;
  return Math.max(0, Math.floor((nonWs * 3) / 4) - Math.min(pad, 2));
}

/**
 * The size of the media a JSON object holds under `key`: base64, and either said to be by the object (a blob, base64 by
 * name, a picture or a sound, a type that is no text) or, in a document, looking it: a document's own text can be of
 * base64's letters alone, as a list of hashes is.
 */
function mediaBytes(holder: Record<string, unknown>, key: string, value: string, min = MIN_BASE64_LEN): number | null {
  const mime = holder.media_type ?? holder.mimeType ?? holder.mime_type;
  const said = key === 'blob' || key === 'base64' || ['base64', 'image', 'audio'].includes(holder.type as string) || (typeof mime === 'string' && !/^text\//i.test(mime));
  return said || (holder.type === 'document' && base64Entropy(value, 0, value.length) >= 5.0) ? base64PayloadBytes(value, min, !said) : null;
}

const MEDIA_BLOCK_KEYS = new Set(['type', 'source', 'data', 'mimeType', 'media_type', 'resource']);
const MEDIA_SOURCE_KEYS = new Set(['type', 'data', 'media_type', 'mimeType', 'blob', 'url']);
const MEDIA_TYPES = new Set<unknown>(['image', 'document', 'audio', 'resource']);

function isPureMediaBlock(part: Record<string, unknown>): boolean {
  const only = (value: unknown, keys: Set<string>) => !value || typeof value !== 'object' || Object.keys(value).every(key => keys.has(key));
  return only(part, MEDIA_BLOCK_KEYS) && only(part.source, MEDIA_SOURCE_KEYS) && only(part.resource, MEDIA_SOURCE_KEYS);
}

// A block that names more than its media (an id, a title) keeps it: only the media inside goes, by `makeScrubReplacer`.
function summarizeMediaBlock(part: Record<string, unknown>, strict = false): string | null {
  if (!isPureMediaBlock(part)) return null;
  const minData = strict ? MIN_BASE64_LEN : 16;
  const type = part.type;
  if (type === 'image' || type === 'document' || type === 'audio') {
    const source = part.source && typeof part.source === 'object' ? part.source as Record<string, unknown> : null;
    if (source?.type === 'base64' && typeof source.data === 'string' && (!strict || source.data.length >= minData)) {
      const media = (typeof source.media_type === 'string' && source.media_type) || detectBase64Mime(source.data);
      const size = formatMediaBytes(base64ByteLength(source.data));
      return media ? `[${type}: ${media}, ${size}]` : `[${type}: ${size}]`;
    }
    if (!strict && source?.type === 'url' && typeof source.url === 'string' && source.url) {
      return `[${type}: ${source.url}]`;
    }
    const bytes = typeof part.data === 'string' ? mediaBytes(part, 'data', part.data, minData) : null;
    if (typeof part.data === 'string' && bytes !== null) {
      const media = (typeof part.mimeType === 'string' && part.mimeType)
        || (typeof part.media_type === 'string' && part.media_type)
        || detectBase64Mime(part.data);
      const size = formatMediaBytes(bytes);
      return media ? `[${type}: ${media}, ${size}]` : `[${type}: ${size}]`;
    }
  }
  if (type === 'resource') {
    const res = part.resource && typeof part.resource === 'object' ? part.resource as Record<string, unknown> : null;
    const bytes = typeof res?.blob === 'string' ? mediaBytes(res, 'blob', res.blob, minData) : null;
    if (typeof res?.blob === 'string' && bytes !== null) {
      const media = (typeof res.mimeType === 'string' && res.mimeType) || detectBase64Mime(res.blob);
      const size = formatMediaBytes(bytes);
      return media ? `[resource: ${media}, ${size}]` : `[resource: ${size}]`;
    }
  }
  return null;
}

function makeScrubReplacer(onChange?: () => void) {
  return function scrubOutputValue(this: unknown, key: string, value: unknown): unknown {
    if (typeof value === 'string') {
      const text = stripEmbeddedDataUris(value);
      if (text !== value) {
        onChange?.();
        return text;
      }
      if (key === 'data' || key === 'blob' || key === 'base64') {
        const bytes = mediaBytes((this ?? {}) as Record<string, unknown>, key, value) ?? (base64Entropy(value, 0, value.length) >= 5.0 ? base64PayloadBytes(value, MIN_BASE64_LEN, true) : null);
        if (bytes !== null) {
          onChange?.();
          const holder = this && typeof this === 'object' ? this as Record<string, unknown> : null;
          const media = (typeof holder?.media_type === 'string' && holder.media_type)
            || (typeof holder?.mimeType === 'string' && holder.mimeType)
            || (typeof holder?.mime_type === 'string' && holder.mime_type)
            || detectBase64Mime(value);
          const size = formatMediaBytes(bytes);
          return media ? `[base64: ${media}, ${size}]` : `[base64: ${size}]`;
        }
      }
      return value;
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const summary = summarizeMediaBlock(value as Record<string, unknown>);
      if (summary !== null) {
        onChange?.();
        return summary;
      }
    }
    return value;
  };
}

const defaultScrub = makeScrubReplacer();

const MIN_BINARY_CONTROL_LEN = 65_536;

function isBinaryControlOutput(text: string): boolean {
  if (text.length < MIN_BINARY_CONTROL_LEN || text.indexOf('\0') === -1) return false;
  let nonNulControl = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if ((c >= 1 && c < 32 && c !== 9 && c !== 10 && c !== 13) || c === 127 || c === 0xFFFD) nonNulControl += 1;
  }
  return nonNulControl * 5 > text.length;
}

/**
 * Replaces base64 media payloads inside arbitrary JSON text in place without `JSON.stringify`, preserving exact
 * formatting, key order, and numeric precision (e.g. 64-bit IDs or `1.0`). `media`: values their own object calls media.
 */
function scrubJsonValuesInPlace(text: string, media: Set<string>): string {
  let parts: string[] | null = null;
  let lastEnd = 0;
  let prevKey: string | null = null;
  let expectValue = false;
  const len = text.length;
  for (let i = 0; i < len;) {
    const c = text.charCodeAt(i);
    if (c === 34) {
      const strStart = i;
      i += 1;
      let escaped = false;
      while (i < len) {
        const sc = text.charCodeAt(i);
        if (escaped) { escaped = false; i += 1; continue; }
        if (sc === 92) { escaped = true; i += 1; continue; }
        if (sc === 34) break;
        i += 1;
      }
      if (i >= len) break;
      const strEnd = i;
      i += 1;
      let look = i;
      while (look < len && text.charCodeAt(look) <= 32) look += 1;
      if (look < len && text.charCodeAt(look) === 58) {
        prevKey = strEnd - strStart <= 32 ? text.slice(strStart + 1, strEnd) : null;
        expectValue = true;
        continue;
      }
      const valLen = strEnd - strStart - 1;
      if (expectValue && valLen >= MIN_BASE64_LEN) {
        const rawVal = text.slice(strStart + 1, strEnd);
        const mediaKey = prevKey === 'data' || prevKey === 'blob' || prevKey === 'content';
        const tryMediaValue = (val: string): string | null => {
          const kept = stripEmbeddedDataUris(val);
          if (kept !== val) return kept;
          if (!mediaKey) return null;
          const bytes = base64PayloadBytes(val);
          if (bytes === null) return null;
          const mime = detectBase64Mime(val, 0, val.length);
          if (mime !== null && base64Entropy(val, 0, val.length) >= 5.0) {
            return `[base64: ${mime}, ${formatMediaBytes(bytes)}]`;
          }
          return prevKey !== 'content' && media.has(val) ? `[base64: ${formatMediaBytes(bytes)}]` : null;
        };
        let replacement: string | null = null;
        if (rawVal.indexOf('\\') === -1) {
          replacement = tryMediaValue(rawVal);
        } else if (mediaKey || /;base64,/i.test(rawVal)) {
          try {
            replacement = tryMediaValue(JSON.parse(text.slice(strStart, strEnd + 1)) as string);
          } catch { /* keep original string */ }
        }
        if (replacement !== null) {
          (parts ??= []).push(text.slice(lastEnd, strStart), JSON.stringify(replacement));
          lastEnd = strEnd + 1;
        }
      }
      prevKey = null;
      expectValue = false;
      continue;
    }
    if (c === 44 || c === 123 || c === 91 || c === 125 || c === 93) {
      prevKey = null;
      expectValue = c === 91;
    } else if (c === 58) {
      expectValue = true;
    }
    i += 1;
  }
  if (!parts) return text;
  parts.push(text.slice(lastEnd));
  return parts.join('');
}

function scrubStringifiedJson(text: string): string {
  let start = 0;
  while (start < text.length && text.charCodeAt(start) <= 32) start += 1;
  if (start >= text.length) return text;
  const first = text.charCodeAt(start);
  if (first !== 123 && first !== 91) return text;
  const maybeMedia = text.includes('"base64"') || text.includes('data:') || text.includes('DATA:') || text.includes('"blob"')
    || (text.includes('"data"') && (text.includes('"image"') || text.includes('"document"') || text.includes('"audio"')));
  if (!maybeMedia) return text;
  let parsed: unknown;
  const named = new Set<string>();
  try {
    parsed = JSON.parse(text, function (this: Record<string, unknown>, key, value: unknown) {
      if (typeof value === 'string' && mediaBytes(this, key, value) !== null) named.add(value);
      return value;
    });
  } catch {
    return text;
  }
  if (Array.isArray(parsed) && parsed.length > 0 && parsed.every(part => part && typeof part === 'object' && !Array.isArray(part))) {
    const parts: string[] = [];
    let hasMedia = false;
    let allBlocks = true;
    for (const part of parsed as Record<string, unknown>[]) {
      if (part.type === 'text' && Object.keys(part).every(k => k === 'type' || k === 'text')) {
        const raw = typeof part.text === 'string' ? part.text : '';
        const cleaned = stripEmbeddedDataUris(raw);
        if (cleaned !== raw) hasMedia = true;
        parts.push(cleaned);
      } else {
        const media = summarizeMediaBlock(part, true);
        if (media === null) {
          allBlocks = false;
          break;
        }
        hasMedia = true;
        parts.push(media);
      }
    }
    if (allBlocks && hasMedia) return parts.join('\n');
  } else if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const media = summarizeMediaBlock(parsed as Record<string, unknown>, true);
    if (media !== null) return media;
  }
  return scrubJsonValuesInPlace(text, named);
}

/** The line after the newline at `at`, where it is of base64's letters alone; else ''. */
function wrappedLine(text: string, at: number): string {
  const c = text.charCodeAt(at);
  if (c !== 10 && c !== 13) return '';
  const start = at + (c === 13 && text.charCodeAt(at + 1) === 10 ? 2 : 1);
  let end = start;
  while (end < text.length && end - start <= 128 && isBase64PayloadCode(text.charCodeAt(end))) end += 1;
  return end === text.length || text.charCodeAt(end) === 10 || text.charCodeAt(end) === 13 ? text.slice(start, end) : '';
}

function stripEmbeddedDataUris(text: string): string {
  if (text.length < MIN_BASE64_LEN + 13) return text;
  let parts: string[] | null = null;
  let lastEnd = 0;
  for (let pos = 0; pos < text.length;) {
    const semi = text.indexOf(';', pos);
    if (semi < 0) break;
    if (!matchAsciiLower(text, semi, ';base64,')) {
      pos = semi + 1;
      continue;
    }
    const minColon = Math.max(lastEnd + 4, semi - 129);
    let colon = -1;
    for (let i = semi - 1; i >= minColon; i--) {
      const c = text.charCodeAt(i);
      if (c === 58) { colon = i; break; }
      if (isInvalidMimeCode(c)) break;
    }
    if (colon < 0 || colon + 1 >= semi || !matchAsciiLower(text, colon - 4, 'data:')) {
      pos = semi + 8;
      continue;
    }
    let p = semi + 8;
    let nonWs = 0;
    let pad = 0;
    while (p < text.length) {
      const c = text.charCodeAt(p);
      if (isBase64PayloadCode(c)) {
        nonWs += 1;
        pad = c === 61 ? pad + 1 : 0;
        p += 1;
      } else {
        break;
      }
    }
    // Wrapped at one width: up to the last line base64 can end on before one that is the command's own (`isOwnLine`); all its
    // full lines where it can end on none of them, its header on the first.
    const first = nonWs;
    for (let at = p, total = nonWs, width = 0, ends = false, line = ''; !pad && (line = wrappedLine(text, at)) !== ''; ) {
      width ||= Math.max(first, line.length);
      const short = line.length < width;
      if (width > 128 || line.length > width || isOwnLine(line, total + line.length, short)) break;
      at += (text.charCodeAt(at) === 13 && text.charCodeAt(at + 1) === 10 ? 2 : 1) + line.length;
      total += line.length;
      pad = line.length - line.replace(/=+$/, '').length;
      if (total % 4 === 0 || !ends) [p, nonWs] = [at, total];
      ends ||= total % 4 === 0;
      if (short) break;
    }
    // Lines left to the command do not leave a wrapped one too short to be media.
    if (nonWs >= (nonWs > first ? MIN_BASE64_LEN / 2 : MIN_BASE64_LEN)) {
      const bytes = Math.max(0, Math.floor((nonWs * 3) / 4) - Math.min(pad, 2));
      const dataStart = colon - 4;
      const mime = text.slice(colon + 1, semi);
      (parts ??= []).push(text.slice(lastEnd, dataStart), `[data: ${mime}, ${formatMediaBytes(bytes)}]`);
      lastEnd = p;
      pos = p;
    } else {
      pos = semi + 8;
    }
  }
  if (!parts) return text;
  parts.push(text.slice(lastEnd));
  return parts.join('');
}

/** Shannon entropy in bits/char over the 64-symbol base64 alphabet (real base64 media is ~5.8–6.0; paths/text < 4.6). */
function base64Entropy(text: string, start: number, end: number): number {
  const counts = new Int32Array(64);
  let total = 0;
  const sampleEnd = Math.min(end, start + 16_384);
  for (let i = start; i < sampleEnd; i++) {
    const c = text.charCodeAt(i);
    let idx = -1;
    if (c >= 65 && c <= 90) idx = c - 65;
    else if (c >= 97 && c <= 122) idx = c - 71;
    else if (c >= 48 && c <= 57) idx = c + 4;
    else if (c === 43) idx = 62;
    else if (c === 47) idx = 63;
    if (idx >= 0) { counts[idx] += 1; total += 1; }
  }
  if (!total) return 0;
  let h = 0;
  for (let i = 0; i < 64; i++) {
    const n = counts[i];
    if (n > 0) {
      const p = n / total;
      h -= p * Math.log2(p);
    }
  }
  return h;
}

/**
 * Whether a line right after wrapped base64 is the command's own (`echo passed`), not the media's: the media could not end
 * on it, `total` characters with it, as base64 ends (`short` of the wrap width, or padded). Of those it could end on, one
 * unpadded and a word's length is kept, being at worst a word's length of base64, and so is a longer word, or a hash, which
 * alone can be as wide as the wrap (one colour repeated, four letters at most, as `d3d3`, is none).
 */
function isOwnLine(line: string, total: number, short: boolean): boolean {
  const padded = line.includes('=');
  if ((short || padded) && (total % 4 !== 0 || !/^[^=]*={0,2}$/.test(line))) return true;
  return !padded && ((short && (line.length <= 24 || /^[A-Z]?[a-z]+$/.test(line))) || (/^[0-9a-f]{32,}$/.test(line) && new Set(line).size > 4));
}

function stripRawBase64Runs(text: string): string {
  if (text.length < MIN_RAW_BASE64_LEN) return text;
  let hasMagic = false;
  for (const [prefix] of MAGIC_PREFIXES) {
    if (text.indexOf(prefix) !== -1) { hasMagic = true; break; }
  }
  if (!hasMagic) return text;
  let parts: string[] | null = null;
  let lastEnd = 0;
  for (let i = 0; i < text.length;) {
    const startCode = text.charCodeAt(i);
    if (!isBase64PayloadCode(startCode) || startCode === 61) {
      i += 1;
      continue;
    }
    const runStart = i;
    let nonWs = 0;
    let pad = 0;
    let slashes = 0;
    let lineLen = 0;
    let wrapWidth = 0;
    let hasUpper = false;
    let hasLower = false;
    let hasDigit = false;
    let seenPad = false;
    let lastNonWsEnd = i;
    let own = 0;
    while (i < text.length) {
      const c = text.charCodeAt(i);
      if (c >= 65 && c <= 90) {
        if (seenPad) break;
        hasUpper = true; nonWs += 1; lineLen += 1; i += 1; lastNonWsEnd = i;
      } else if (c >= 97 && c <= 122) {
        if (seenPad) break;
        hasLower = true; nonWs += 1; lineLen += 1; i += 1; lastNonWsEnd = i;
      } else if (c >= 48 && c <= 57) {
        if (seenPad) break;
        hasDigit = true; nonWs += 1; lineLen += 1; i += 1; lastNonWsEnd = i;
      } else if (c === 43 || c === 47) {
        if (seenPad) break;
        if (c === 47) slashes += 1;
        nonWs += 1; lineLen += 1; i += 1; lastNonWsEnd = i;
      } else if (c === 61) {
        if (pad >= 2) break;
        seenPad = true; pad += 1; nonWs += 1; lineLen += 1; i += 1; lastNonWsEnd = i;
      } else if (c === 10 || c === 13) {
        // Multi-line base64 must use an exact fixed wrap width >= 60 (e.g. 64 or 76), never variable path/wallet lists.
        if (seenPad || lineLen < 60 || lineLen > 128) break;
        if (wrapWidth === 0) wrapWidth = lineLen;
        else if (lineLen !== wrapWidth) break;
        let next = i + 1;
        if (c === 13 && next < text.length && text.charCodeAt(next) === 10) next += 1;
        if (next >= text.length) break;
        const nc = text.charCodeAt(next);
        if (!isBase64PayloadCode(nc) || nc === 61) break;
        if (detectBase64Mime(text, next, Math.min(text.length, next + 16)) !== null) break;
        let scan = next;
        const limit = Math.min(text.length, next + wrapWidth + 1);
        let pure = true;
        while (scan < limit) {
          const sc = text.charCodeAt(scan);
          if (sc === 10 || sc === 13) break;
          if (!isBase64PayloadCode(sc)) { pure = false; break; }
          scan += 1;
        }
        const nextLen = scan - next;
        if (!pure || nextLen === 0 || nextLen > wrapWidth) break;
        if (scan < text.length && text.charCodeAt(scan) !== 10 && text.charCodeAt(scan) !== 13) break;
        if (isOwnLine(text.slice(next, scan), nonWs + nextLen, nextLen < wrapWidth)) { own = nextLen; break; }
        // An intermediate line shorter than `wrapWidth` ends the block only if it is the final line (followed by non-base64/EOF).
        if (nextLen < wrapWidth) {
          let after = scan;
          if (after < text.length && text.charCodeAt(after) === 13) after += 1;
          if (after < text.length && text.charCodeAt(after) === 10) after += 1;
          if (after < text.length && isBase64PayloadCode(text.charCodeAt(after))) {
            let probe = after;
            while (probe < text.length && isBase64PayloadCode(text.charCodeAt(probe))) probe += 1;
            if (probe - after === wrapWidth) break;
          }
        }
        i = next;
        lineLen = 0;
      } else {
        break;
      }
    }
    // `own`: a last line kept in error does not leave the rest too short to be media.
    if (nonWs + own >= MIN_RAW_BASE64_LEN && hasUpper && hasLower && hasDigit && slashes * 20 <= nonWs) {
      // Require an explicit binary magic prefix (JPEG, PNG, GIF, WebP, PDF, ZIP, gzip) — never guess headerless
      // equal-width digests, IDs, or signatures as base64.
      const mime = detectBase64Mime(text, runStart, lastNonWsEnd);
      if (mime !== null && base64Entropy(text, runStart, lastNonWsEnd) >= 5.0) {
        const bytes = Math.max(0, Math.floor((nonWs * 3) / 4) - Math.min(pad, 2));
        const tag = `[base64: ${mime}, ${formatMediaBytes(bytes)}]`;
        (parts ??= []).push(text.slice(lastEnd, runStart), tag);
        lastEnd = lastNonWsEnd;
      }
    }
  }
  if (!parts) return text;
  parts.push(text.slice(lastEnd));
  return parts.join('');
}

/** Tracks an in-progress raw base64 or `data:<mime>;base64,` media stream across `Turn.delta` / ACP chunks. */
export interface LiveMediaState {
  kind: 'base64' | 'data';
  mime: string;
  nonWs: number;
  pad: number;
  seenPad: boolean;
  wrapWidth: number;
  pending: string;
  pendingNewline: string;
  prefix: string;
}

function formatLiveMediaTag(state: LiveMediaState): string {
  const nonWs = state.nonWs + state.pending.length;
  const bytes = Math.max(0, Math.floor((nonWs * 3) / 4) - Math.min(state.pad, 2));
  return `[${state.kind}: ${state.mime}, ${formatMediaBytes(bytes)}]`;
}

function boundedLive(text: string, maxLen: number | null): string {
  return maxLen !== null && text.length > maxLen ? text.slice(-maxLen) : text;
}

/** Consumes incoming chunk bytes into an active `LiveMediaState`; returns remaining unconsumed tail if the run ended. */
function consumeLiveMedia(state: LiveMediaState, chunk: string): { ended: boolean; rest: string } {
  if (state.kind === 'data' || state.wrapWidth === 0) {
    let pos = 0;
    while (pos < chunk.length) {
      const c = chunk.charCodeAt(pos);
      if (!isBase64PayloadCode(c)) return { ended: true, rest: chunk.slice(pos) };
      if (c === 61) {
        if (state.pad >= 2) return { ended: true, rest: chunk.slice(pos) };
        state.seenPad = true;
        state.pad += 1;
        state.nonWs += 1;
      } else {
        if (state.seenPad) return { ended: true, rest: chunk.slice(pos) };
        state.nonWs += 1;
      }
      pos += 1;
    }
    return { ended: false, rest: '' };
  }
  // Multi-line fixed-width wrapped base64: validate each line before consuming so trailing plain text is never eaten.
  for (let pos = 0; pos < chunk.length;) {
    const c = chunk.charCodeAt(pos);
    if (c === 10 && state.pending === '' && state.pendingNewline === '\r') {
      state.pendingNewline = '\r\n';
      pos += 1;
      continue;
    }
    if (c === 10 || c === 13) {
      const hasCrLf = c === 13 && pos + 1 < chunk.length && chunk.charCodeAt(pos + 1) === 10;
      const nl = hasCrLf ? '\r\n' : chunk[pos];
      const nextPos = pos + (hasCrLf ? 2 : 1);
      // The piece before ended with a whole line, its newline first in this one.
      if (state.pending === '' && state.pendingNewline === '') {
        state.pendingNewline = nl;
        pos = nextPos;
        continue;
      }
      const line = state.pending;
      let valid = line.length > 0 && line.length <= state.wrapWidth && detectBase64Mime(line) === null;
      let linePad = 0;
      let lineSeenPad = state.seenPad;
      if (valid) {
        for (let k = 0; k < line.length; k++) {
          const lc = line.charCodeAt(k);
          if (!isBase64PayloadCode(lc)) { valid = false; break; }
          if (lc === 61) {
            if (linePad >= 2) { valid = false; break; }
            lineSeenPad = true;
            linePad += 1;
          } else if (lineSeenPad) { valid = false; break; }
        }
        if (isOwnLine(line, state.nonWs + line.length, line.length < state.wrapWidth)) valid = false;
      }
      if (!valid) {
        const rest = state.pendingNewline + line + nl + chunk.slice(nextPos);
        state.pending = '';
        state.pendingNewline = '';
        return { ended: true, rest };
      }
      state.nonWs += line.length;
      state.pad = linePad;
      state.seenPad = lineSeenPad;
      state.pending = '';
      if (line.length < state.wrapWidth || state.seenPad) {
        state.pendingNewline = '';
        return { ended: true, rest: nl + chunk.slice(nextPos) };
      }
      state.pendingNewline = nl;
      pos = nextPos;
      continue;
    }
    if (!isBase64PayloadCode(c)) {
      const rest = state.pendingNewline + state.pending + chunk.slice(pos);
      state.pending = '';
      state.pendingNewline = '';
      return { ended: true, rest };
    }
    state.pending += chunk[pos];
    pos += 1;
    if (state.pending.length > state.wrapWidth) {
      const rest = state.pendingNewline + state.pending + chunk.slice(pos);
      state.pending = '';
      state.pendingNewline = '';
      return { ended: true, rest };
    }
  }
  return { ended: false, rest: '' };
}

/** Detects an active trailing `data:<mime>;base64,...` URI or magic-prefixed raw base64 run reaching the end of `text`. */
function detectTrailingMedia(text: string, maxLen: number | null): LiveMediaState | null {
  if (text.length < MIN_BASE64_LEN) return null;
  let dataNonWs = 0;
  let dataPad = 0;
  let dataScan = text.length - 1;
  while (dataScan >= 0 && isBase64PayloadCode(text.charCodeAt(dataScan))) {
    const c = text.charCodeAt(dataScan);
    dataNonWs += 1;
    if (c === 61 && dataNonWs <= 2) dataPad += 1;
    dataScan -= 1;
  }
  if (dataNonWs >= MIN_BASE64_LEN && dataScan >= 7 && matchAsciiLower(text, dataScan - 7, ';base64,')) {
    const semi = dataScan - 7;
    const minColon = Math.max(4, semi - 129);
    let colon = -1;
    for (let i = semi - 1; i >= minColon; i--) {
      const c = text.charCodeAt(i);
      if (c === 58) { colon = i; break; }
      if (isInvalidMimeCode(c)) break;
    }
    if (colon >= 4 && colon + 1 < semi && matchAsciiLower(text, colon - 4, 'data:')) {
      const mime = text.slice(colon + 1, semi);
      const rawPrefix = text.slice(0, colon - 4);
      const cleanPrefix = sanitizeStepOutput(rawPrefix) ?? rawPrefix;
      const prefix = boundedLive(cleanPrefix, maxLen !== null ? Math.max(0, maxLen - 64) : null);
      return { kind: 'data', mime, nonWs: dataNonWs, pad: dataPad, seenPad: dataPad > 0, wrapWidth: 0, pending: '', pendingNewline: '', prefix };
    }
  }
  if (text.length < MIN_RAW_BASE64_LEN) return null;
  let runEnd = text.length;
  let trailingPending = '';
  let trailingNl = '';
  if (text.endsWith('\r\n')) { trailingNl = '\r\n'; runEnd -= 2; }
  else if (text.endsWith('\n') || text.endsWith('\r')) { trailingNl = text[text.length - 1]; runEnd -= 1; }
  else {
    let p = text.length - 1;
    while (p >= 0 && text.length - p <= 128 && isBase64PayloadCode(text.charCodeAt(p))) p -= 1;
    if (p >= 0 && (text.charCodeAt(p) === 10 || text.charCodeAt(p) === 13) && text.length - 1 - p < 128) {
      trailingPending = text.slice(p + 1);
      if (text.charCodeAt(p) === 10 && p > 0 && text.charCodeAt(p - 1) === 13) { trailingNl = '\r\n'; runEnd = p - 1; }
      else { trailingNl = text[p]; runEnd = p; }
    }
  }
  let scan = runEnd;
  let wrapWidth = 0;
  let nonWs = 0;
  let pad = 0;
  let slashes = 0;
  let hasUpper = false;
  let hasLower = false;
  let hasDigit = false;
  let lines = 0;
  while (scan > 0) {
    let lineStart = scan;
    while (lineStart > 0 && isBase64PayloadCode(text.charCodeAt(lineStart - 1))) lineStart -= 1;
    const len = scan - lineStart;
    if (len === 0) break;
    if (lines > 0 && (len < 60 || len > 128 || (wrapWidth > 0 && len !== wrapWidth))) break;
    let lineHasUpper = false;
    let lineHasLower = false;
    let lineHasDigit = false;
    let lineSlashes = 0;
    for (let k = lineStart; k < scan; k++) {
      const c = text.charCodeAt(k);
      if (c >= 65 && c <= 90) lineHasUpper = true;
      else if (c >= 97 && c <= 122) lineHasLower = true;
      else if (c >= 48 && c <= 57) lineHasDigit = true;
      else if (c === 47) lineSlashes += 1;
    }
    if (lines === 0) {
      for (let k = scan - 1; k >= lineStart && text.charCodeAt(k) === 61; k--) pad += 1;
      if (len >= 60 && len <= 128 && (trailingNl || trailingPending)) wrapWidth = len;
    }
    nonWs += len;
    slashes += lineSlashes;
    hasUpper ||= lineHasUpper;
    hasLower ||= lineHasLower;
    hasDigit ||= lineHasDigit;
    lines += 1;
    const mime = detectBase64Mime(text, lineStart, scan);
    if (mime !== null) {
      if (nonWs + trailingPending.length >= MIN_RAW_BASE64_LEN && hasUpper && hasLower && hasDigit && slashes * 20 <= nonWs
          && base64Entropy(text, lineStart, runEnd) >= 5.0) {
        const finalWrap = lines > 1 ? wrapWidth : (trailingNl && len >= 60 && len <= 128 ? len : 0);
        if (finalWrap === 0 && (trailingNl || trailingPending)) return null;
        if (lines > 1 && isOwnLine(text.slice(Math.max(text.lastIndexOf('\n', runEnd - 1), text.lastIndexOf('\r', runEnd - 1)) + 1, runEnd), nonWs, false)) return null;
        const rawPrefix = text.slice(0, lineStart);
        const cleanPrefix = sanitizeStepOutput(rawPrefix) ?? rawPrefix;
        const prefix = boundedLive(cleanPrefix, maxLen !== null ? Math.max(0, maxLen - 64) : null);
        return {
          kind: 'base64',
          mime,
          nonWs,
          pad,
          seenPad: pad > 0,
          wrapWidth: finalWrap,
          pending: finalWrap > 0 ? trailingPending : '',
          pendingNewline: finalWrap > 0 ? trailingNl : '',
          prefix,
        };
      }
      return null;
    }
    if (lineStart === 0) break;
    const prev = text.charCodeAt(lineStart - 1);
    if (prev !== 10 && prev !== 13) break;
    if (len < 60 || len > 128) break;
    if (wrapWidth === 0) wrapWidth = len;
    else if (len !== wrapWidth) break;
    scan = prev === 10 && lineStart >= 2 && text.charCodeAt(lineStart - 2) === 13 ? lineStart - 2 : lineStart - 1;
  }
  return null;
}

const LIVE_SCAN_OVERLAP = MIN_RAW_BASE64_LEN + 256;
/** How much of a running step's output is shown live, its end (`turn.ts`, `showSteps`); the record keeps it whole. */
export const LIVE_TAIL = 16_000;

/**
 * Appends a streamed chunk to a step's output while tracking active base64/data-URI media runs before any tail
 * truncation, so >16 KB streamed media never leaks raw base64 into live UI or interrupted step logs and plain
 * text stays untouched (bounded to `maxLen` when set, or full-length when `maxLen === null`).
 */
export function appendLiveStepOutput(
  step: { output: string; liveTail?: { of: string; text: string }; liveMedia?: LiveMediaState },
  chunk: string,
  maxLen: number | null,
): void {
  if (!chunk) return;
  let pending = chunk;
  while (pending) {
    if (step.liveMedia) {
      const state = step.liveMedia;
      const { ended, rest } = consumeLiveMedia(state, pending);
      const tag = formatLiveMediaTag(state);
      step.output = boundedLive(state.prefix + tag, maxLen);
      if (maxLen === null) step.liveTail = { of: step.output, text: (state.prefix.slice(-LIVE_TAIL) + tag).slice(-LIVE_TAIL) };
      if (!ended) return;
      step.liveMedia = undefined;
      pending = rest;
      continue;
    }
    // An output kept whole is only added to, its end kept beside it (`liveTail`): cutting the end off the whole for each
    // piece copies all of it.
    const kept = maxLen !== null ? '' : step.liveTail?.of === step.output ? step.liveTail.text : step.output.slice(-LIVE_TAIL);
    const tail = maxLen !== null ? step.output : kept.slice(-LIVE_SCAN_OVERLAP);
    const window = tail + pending;
    const trailing = detectTrailingMedia(window, maxLen);
    const cleaned = trailing ? '' : sanitizeStepOutput(window) ?? window;
    if (maxLen === null && !trailing && cleaned.startsWith(tail)) {
      const added = cleaned.slice(tail.length);
      step.output += added;
      step.liveTail = { of: step.output, text: (kept + added).slice(-LIVE_TAIL) };
      return;
    }
    const head = step.output.slice(0, step.output.length - tail.length);
    if (trailing) {
      if (head) trailing.prefix = boundedLive(head + trailing.prefix, maxLen !== null ? Math.max(0, maxLen - 64) : null);
      step.liveMedia = trailing;
      step.output = boundedLive(trailing.prefix + formatLiveMediaTag(trailing), maxLen);
      return;
    }
    step.output = boundedLive(head + cleaned, maxLen);
    return;
  }
}

/** A step's output as it ends: its last line, come with no newline after it, is told from the media before it as one with. */
export function endedOutput(step: Parameters<typeof appendLiveStepOutput>[0]): string {
  if (step.liveMedia?.pending) {
    appendLiveStepOutput(step, '\n', null);
    step.output = step.output.replace(/\n$/, '');
  }
  return step.output;
}

/**
 * Strips raw binary control dumps, stringified JSON media blocks, embedded `data:<mime>;base64,...` URIs, and
 * magic-prefixed raw base64 media runs without ever truncating real text, code, hashes, or identifiers.
 */
export function sanitizeStepOutput(output: string | null): string | null {
  if (output === null || output.length < MIN_BASE64_LEN) return output;
  if (isBinaryControlOutput(output)) return `[binary output, ${formatMediaBytes(Buffer.byteLength(output))}]`;
  let text = scrubStringifiedJson(output);
  text = stripEmbeddedDataUris(text);
  text = stripRawBase64Runs(text);
  return text;
}

/** A tool result's text, as a step's output is read from it: the conversation's, and a sub-agent's. Base64 media blocks are summarized instead of dumped raw. */
export const resultText = (content: unknown): string => {
  if (typeof content === 'string') {
    return sanitizeStepOutput(content) ?? content;
  }
  if (Array.isArray(content) && content.every(part => part && typeof part === 'object' && !Array.isArray(part))) {
    const parts: string[] = [];
    for (const part of content as Record<string, unknown>[]) {
      if (part.type === 'text') {
        const text = typeof part.text === 'string' ? part.text : '';
        parts.push(sanitizeStepOutput(text) ?? text);
      } else {
        const media = summarizeMediaBlock(part) ?? (MEDIA_TYPES.has(part.type) && !isPureMediaBlock(part) ? JSON.stringify(part, defaultScrub) : null);
        if (media === null) {
          parts.length = 0;
          break;
        }
        parts.push(media);
      }
    }
    if (parts.length === content.length) return parts.join('\n');
  } else if (content && typeof content === 'object' && !Array.isArray(content)) {
    const media = summarizeMediaBlock(content as Record<string, unknown>);
    if (media !== null) return media;
  }
  const serialized = JSON.stringify(content ?? '', defaultScrub);
  return sanitizeStepOutput(serialized) ?? serialized;
};

/** Fast-path JSONL line sanitizer: leaves non-step and <= 4 KB lines untouched; re-serializes only modified step outputs. */
export function sanitizeStepLine(line: Buffer): Buffer {
  if (line.length <= STEP_LINE_FAST_BYTES || !line.subarray(0, 128).includes('"type":"step"')) return line;
  try {
    const rec = JSON.parse(line.toString('utf8')) as { type?: unknown; output?: unknown };
    if (rec?.type !== 'step' || typeof rec.output !== 'string') return line;
    const cleaned = sanitizeStepOutput(rec.output);
    return cleaned === rec.output ? line : Buffer.from(JSON.stringify({ ...rec, output: cleaned }));
  } catch {
    return line;
  }
}

export type FilteredLine = Buffer | null | 'stop';

/**
 * Streams `sourceFile` through `transform` into `destFile` in 256 KB buffered async chunks (O(1) RAM).
 * Keeps `scanLogAsync` outside `onDisk` so torn-tail repair never deadlocks on the serialized disk queue.
 */
export async function streamFilteredLog(
  sourceFile: string,
  destFile: string,
  transform: (line: Buffer) => FilteredLine,
  options: { flag?: string; mode?: number } = {},
): Promise<void> {
  const handle = await onDisk(() => fs.promises.open(destFile, options.flag ?? 'w', options.mode ?? 0o600));
  const pending: Buffer[] = [];
  let pendingBytes = 0;
  const flush = async () => {
    if (!pendingBytes) return;
    const chunk = pending.length === 1 ? pending[0] : Buffer.concat(pending, pendingBytes);
    pending.length = 0;
    pendingBytes = 0;
    await onDisk(async () => {
      for (let at = 0; at < chunk.length;) {
        const { bytesWritten } = await handle.write(chunk, at, chunk.length - at);
        if (!bytesWritten) throw new Error(`Write to ${destFile} made no progress.`);
        at += bytesWritten;
      }
    });
  };
  let failed: unknown = null;
  try {
    await scanLogAsync(sourceFile, async line => {
      const out = transform(line);
      if (out === 'stop') return false;
      if (out === null) return true;
      pending.push(out, NEWLINE);
      pendingBytes += out.length + 1;
      if (pendingBytes >= STREAM_BUFFER) await flush();
      return true;
    });
    await flush();
  } catch (error) {
    failed = error;
    throw error;
  } finally {
    try {
      await onDisk(() => handle.close());
    } catch (closeError) {
      if (!failed) throw closeError;
    }
  }
}
