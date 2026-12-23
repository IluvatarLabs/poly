// JSON with comments (OpenCode's and Kilo's configuration files, Pi's `mcp.json`), read and edited with `jsonc-parser`,
// the parser OpenCode itself reads and edits its configuration with: comments and trailing commas allowed, a leading byte
// order mark skipped as OpenCode's own read skips it. An edit is made as an editor would make it: the one member set,
// added or taken out, and every other byte of the file, its comments, order and spacing, left as it was.
import { applyEdits, createScanner, format, modify, parse, parseTree, printParseErrorCode, type Edit, type FormattingOptions, type Node, type ParseError } from 'jsonc-parser';

const BOM = '\uFEFF';
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The document's value; throws, saying where, at anything OpenCode's own read refuses. */
export function parseJsonc(text: string): unknown {
  const source = text.startsWith(BOM) ? text.slice(1) : text;
  const errors: ParseError[] = [];
  const value = parse(source, errors, { allowTrailingComma: true });
  if (errors.length) {
    const lines = source.slice(0, errors[0].offset).split('\n');
    throw new Error(`${printParseErrorCode(errors[0].error)} at line ${lines.length}, column ${lines.at(-1)!.length + 1}`);
  }
  return value;
}

/** The value at `keys` (the last of a key named twice, as JSON reads it), else undefined. */
export function readAt(text: string, keys: string[]): unknown {
  if (!text.trim()) return undefined;
  let value = parseJsonc(text);
  for (const key of keys) {
    if (!isObject(value) || !Object.hasOwn(value, key)) return undefined;
    value = value[key];
  }
  return value;
}

/** For what an edit adds: the file's own step of indentation (its first indented line's, else two spaces). */
function layoutOf(text: string): FormattingOptions {
  const step = /\n([ \t]+)\S/.exec(text)?.[1] ?? '  ';
  return step.startsWith('\t') ? { insertSpaces: false, tabSize: 4, eol: '\n' } : { insertSpaces: true, tabSize: step.length, eol: '\n' };
}
/** The members along `keys` from the root, as far as they go: in each object the last of that name, as JSON reads a key
 *  named twice (jsonc-parser's own lookup takes the first). */
function membersAlong(text: string, keys: string[]): { root: Node; along: Node[] } {
  const root = parseTree(text, [], { allowTrailingComma: true })!;
  const along: Node[] = [];
  let object: Node | undefined = root;
  for (const key of keys) {
    const member: Node | undefined = object?.type === 'object' ? object.children!.findLast(item => item.children![0].value === key) : undefined;
    if (!member) break;
    along.push(member);
    object = member.children![1];
  }
  return { root, along };
}

/**
 * The text with `value` at `keys`, objects on the way made where missing, each new one on lines of its own in the file's
 * own indentation and line ends; an empty text is an empty object. `created`: the depth of the first member it made, else
 * null. Throws where something on the way is not an object.
 */
export function setAt(text: string, keys: string[], value: unknown): { text: string; created: number | null } {
  const whole = text.trim() ? text : '{}\n';
  const bom = whole.startsWith(BOM) ? BOM : '';
  const source = whole.slice(bom.length);
  parseJsonc(source);
  const { root, along } = membersAlong(source, keys);
  const depth = along.length;
  const node = depth ? along[depth - 1].children![1] : root;
  let edit: Edit;
  if (depth === keys.length) edit = { offset: node.offset, length: node.length, content: JSON.stringify(value) };
  else if (node.type !== 'object') throw new Error(`"${keys.slice(0, depth).join('.')}" is not an object`);
  else {
    // jsonc-parser's own insertion, made in the object that holds the rest of the way, with nothing else touched.
    const [inside] = modify(source.slice(node.offset, node.offset + node.length), keys.slice(depth), value, {});
    edit = { ...inside, offset: node.offset + inside.offset };
  }
  // Then only what came in laid out: from its comma on, or, in an object that held no member, the braces around it.
  let out = applyEdits(source, [edit]);
  let range = { offset: edit.offset, length: edit.content.length };
  if (!edit.length && !edit.content.startsWith(',')) {
    const scanner = createScanner(out, true);
    scanner.setPosition(edit.offset + edit.content.length);
    scanner.scan();
    range = { offset: edit.offset - 1, length: scanner.getTokenOffset() + 2 - edit.offset };
  }
  out = applyEdits(out, format(out, range, layoutOf(source)));
  return { text: bom + out, created: depth === keys.length ? null : depth };
}
/** Where the comma just after `at` starts, only comments and blank space between, else -1. */
function commaAfter(text: string, at: number): number {
  const scanner = createScanner(text, true);
  scanner.setPosition(at);
  scanner.scan();
  return text[scanner.getTokenOffset()] === ',' ? scanner.getTokenOffset() : -1;
}

/**
 * The text without the member at `keys`; unchanged where there is none. A member goes with its comma, and with its line
 * where it stood on one of its own; an object it leaves with nothing but blank space is `{}`. (jsonc-parser's own removal
 * also takes the comments before a member, and leaves `{,}` of an only member with a trailing comma.)
 */
export function removeAt(text: string, keys: string[]): string {
  if (!text.trim()) return text;
  const bom = text.startsWith(BOM) ? BOM : '';
  const source = text.slice(bom.length);
  parseJsonc(source);
  const { along } = membersAlong(source, keys);
  if (along.length !== keys.length) return text;
  const member = along.at(-1)!;
  const object = member.parent!;
  const members = object.children!;
  const keyStart = member.offset;
  const valueEnd = member.offset + member.length;
  const comma = commaAfter(source, valueEnd);
  const lineStart = source.lastIndexOf('\n', keyStart - 1);
  if (comma >= 0) {
    const alone = !source.slice(lineStart + 1, keyStart).trim();
    const rest = source.slice(comma + 1);
    const cut = lineStart > 0 && source[lineStart - 1] === '\r' ? lineStart - 1 : lineStart;
    return bom + (alone ? source.slice(0, cut) + rest.replace(/^[ \t]+(?=\r?\n|$)/, '') : source.slice(0, keyStart) + rest.replace(/^[ \t]+/, ''));
  }
  // The last member: the comma before it goes with it.
  const index = members.indexOf(member);
  if (index > 0) {
    const before = members[index - 1];
    return bom + source.slice(0, commaAfter(source, before.offset + before.length)) + source.slice(valueEnd);
  }
  // The only member: it goes with its line where it stood alone on one, the object's comments kept.
  const objectEnd = object.offset + object.length;
  const lineEnd = source.indexOf('\n', valueEnd);
  const alone = lineStart > object.offset && !source.slice(lineStart + 1, keyStart).trim()
    && lineEnd !== -1 && lineEnd < objectEnd && !source.slice(valueEnd, lineEnd).trim();
  const left = alone ? source.slice(0, lineStart) + source.slice(lineEnd) : source.slice(0, keyStart) + source.slice(valueEnd);
  const end = objectEnd - (source.length - left.length);
  return bom + (left.slice(object.offset + 1, end - 1).trim() ? left : left.slice(0, object.offset + 1) + left.slice(end - 1));
}
