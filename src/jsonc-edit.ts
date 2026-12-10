// A small edit of a JSON-with-comments file (OpenCode's `opencode.json` and `opencode.jsonc`, which it reads with comments
// and trailing commas), made as an editor would make it: the one member set, added or taken out, and every other byte of
// the file, its comments, order and spacing, left as it was.

interface Token { kind: '{' | '}' | '[' | ']' | ':' | ',' | 'string' | 'literal'; start: number; end: number }
interface Member { key: string; keyStart: number; value: Value; comma: Token | null }
interface ObjectValue { kind: 'object'; start: number; end: number; members: Member[] }
type Value = ObjectValue | { kind: 'other'; start: number; end: number };

function tokens(text: string): Token[] {
  const out: Token[] = [];
  for (let at = 0; at < text.length;) {
    const char = text[at];
    if (/\s/.test(char) || char === '﻿') { at += 1; continue; }
    if (char === '/' && text[at + 1] === '/') { const end = text.indexOf('\n', at); at = end < 0 ? text.length : end; continue; }
    if (char === '/' && text[at + 1] === '*') {
      const end = text.indexOf('*/', at + 2);
      if (end < 0) throw new Error('a comment is not closed');
      at = end + 2;
      continue;
    }
    if (char === '"') {
      let end = at + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
      if (end >= text.length) throw new Error('a string is not closed');
      out.push({ kind: 'string', start: at, end: end + 1 });
      at = end + 1;
      continue;
    }
    if ('{}[]:,'.includes(char)) { out.push({ kind: char as Token['kind'], start: at, end: at + 1 }); at += 1; continue; }
    let end = at;
    while (end < text.length && !/[\s{}[\]:,"/]/.test(text[end])) end += 1;
    if (end === at) throw new Error(`unexpected "${char}"`);
    out.push({ kind: 'literal', start: at, end });
    at = end;
  }
  return out;
}

/** The document's values with where each lies: JSON's own rules, besides comments and trailing commas. */
function parse(text: string): Value {
  const list = tokens(text);
  let index = 0;
  const next = (): Token => {
    const token = list[index++];
    if (!token) throw new Error('the file ends early');
    return token;
  };
  const value = (): Value => {
    const first = next();
    if (first.kind === '{') {
      const members: Member[] = [];
      for (;;) {
        const token = next();
        if (token.kind === '}') return { kind: 'object', start: first.start, end: token.end, members };
        if (token.kind !== 'string') throw new Error('a key is not a string');
        if (next().kind !== ':') throw new Error('a key has no colon');
        const member: Member = { key: JSON.parse(text.slice(token.start, token.end)) as string, keyStart: token.start, value: value(), comma: null };
        members.push(member);
        const after = next();
        if (after.kind === '}') return { kind: 'object', start: first.start, end: after.end, members };
        if (after.kind !== ',') throw new Error('members are not separated by a comma');
        member.comma = after;
      }
    }
    if (first.kind === '[') {
      for (let depth = 1; ;) {
        const token = next();
        if (token.kind === '[' || token.kind === '{') depth += 1;
        if (token.kind === ']' || token.kind === '}') depth -= 1;
        if (!depth) return { kind: 'other', start: first.start, end: token.end };
      }
    }
    if (first.kind === 'string' || first.kind === 'literal') return { kind: 'other', start: first.start, end: first.end };
    throw new Error(`unexpected "${text.slice(first.start, first.end)}"`);
  };
  const root = value();
  if (index < list.length) throw new Error('more follows the document');
  return root;
}

/** The spaces before the first character of the line `at` is on. */
const indentAt = (text: string, at: number): string => /^[ \t]*/.exec(text.slice(text.lastIndexOf('\n', at - 1) + 1))![0];
/** The file's own step of indentation: its first indented line's, else two spaces. */
const stepOf = (text: string): string => /\n([ \t]+)\S/.exec(text)?.[1] ?? '  ';
/** An object's member by its key, the last where it is there twice (as JSON reads it). */
const memberOf = (object: Value, key: string): Member | undefined =>
  object.kind === 'object' ? object.members.findLast(member => member.key === key) : undefined;
/** The objects from the root along `keys`, as far as they go. */
function walk(root: Value, keys: string[]): Value[] {
  const path = [root];
  for (const key of keys) {
    const found = memberOf(path.at(-1)!, key);
    if (!found) break;
    path.push(found.value);
  }
  return path;
}

/**
 * The text with `value` (JSON) at `keys`, objects on the way made where missing, each new one on lines of its own in the
 * file's own indentation; an empty text is an empty object. `created`: the depth of the first member it made, else null.
 * Throws where something on the way is not an object.
 */
export function setAt(text: string, keys: string[], value: unknown): { text: string; created: number | null } {
  const source = text.trim() ? text : '{}\n';
  const path = walk(parse(source), keys);
  if (path.slice(0, keys.length).some(item => item.kind !== 'object')) throw new Error(`"${keys.slice(0, path.length - 1).join('.')}" is not an object`);
  if (path.length === keys.length + 1) {
    const found = path.at(-1)!;
    return { text: source.slice(0, found.start) + JSON.stringify(value) + source.slice(found.end), created: null };
  }
  // The rest of the way as one new member of the deepest object there, in that object's own indentation.
  const depth = path.length - 1;
  const object = path[depth] as ObjectValue;
  const step = stepOf(source);
  const outer = indentAt(source, object.start);
  const inner = object.members.length ? indentAt(source, object.members[0].keyStart) : outer + step;
  const nested = (rest: string[], indent: string): string => (rest.length === 1
    ? `${JSON.stringify(rest[0])}: ${JSON.stringify(value)}`
    : `${JSON.stringify(rest[0])}: {\n${indent}${step}${nested(rest.slice(1), indent + step)}\n${indent}}`);
  const member = nested(keys.slice(depth), inner);
  const tail = object.members.at(-1);
  if (!tail) {
    const between = source.slice(object.start + 1, object.end - 1);
    const closing = between.trim() ? between : `\n${outer}`;
    return { text: `${source.slice(0, object.start + 1)}\n${inner}${member}${closing}${source.slice(object.end - 1)}`, created: depth };
  }
  return {
    text: tail.comma
      ? `${source.slice(0, tail.comma.end)}\n${inner}${member},${source.slice(tail.comma.end)}`
      : `${source.slice(0, tail.value.end)},\n${inner}${member}${source.slice(tail.value.end)}`,
    created: depth,
  };
}

/**
 * The text without the member at `keys`, and without each member above it, down to depth `keep` (0 the root's), whose
 * object it leaves empty; unchanged where there is none. A member goes with its comma, and with its line where it stood
 * on one of its own.
 */
export function removeAt(text: string, keys: string[], keep: number = keys.length - 1): string {
  if (!text.trim()) return text;
  const path = walk(parse(text), keys);
  if (path.length !== keys.length + 1) return text;
  let depth = keys.length - 1;
  while (depth > keep && (path[depth] as ObjectValue).members.length === 1) depth -= 1;
  const object = path[depth] as ObjectValue;
  const member = memberOf(object, keys[depth])!;
  const index = object.members.indexOf(member);
  if (member.comma) {
    const lineStart = text.lastIndexOf('\n', member.keyStart - 1);
    const alone = !text.slice(lineStart + 1, member.keyStart).trim();
    const rest = text.slice(member.comma.end);
    return alone ? text.slice(0, lineStart) + rest.replace(/^[ \t]+(?=\n|$)/, '') : text.slice(0, member.keyStart) + rest.replace(/^[ \t]+/, '');
  }
  // The last member: the comma before it goes with it.
  if (index > 0) return text.slice(0, object.members[index - 1].comma!.start) + text.slice(member.value.end);
  // The only member: it goes with its line where it stood alone on one, the object's comments kept; `{}` only where
  // nothing but blank space is left between the braces.
  const lineStart = text.lastIndexOf('\n', member.keyStart - 1);
  const lineEnd = text.indexOf('\n', member.value.end);
  const alone = lineStart > object.start && !text.slice(lineStart + 1, member.keyStart).trim()
    && lineEnd !== -1 && lineEnd < object.end && !text.slice(member.value.end, lineEnd).trim();
  const left = alone ? text.slice(0, lineStart) + text.slice(lineEnd) : text.slice(0, member.keyStart) + text.slice(member.value.end);
  const end = object.end - (text.length - left.length);
  return left.slice(object.start + 1, end - 1).trim() ? left : left.slice(0, object.start + 1) + left.slice(end - 1);
}

/** The plain value at `keys` (objects, strings, numbers, true, false and null; an array as undefined), else undefined. */
export function readAt(text: string, keys: string[]): unknown {
  if (!text.trim()) return undefined;
  const path = walk(parse(text), keys);
  if (path.length !== keys.length + 1) return undefined;
  const plain = (value: Value): unknown => {
    if (value.kind === 'object') return Object.fromEntries(value.members.map(member => [member.key, plain(member.value)]));
    try { return JSON.parse(text.slice(value.start, value.end)); } catch { return undefined; }
  };
  return plain(path.at(-1)!);
}
