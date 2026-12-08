import fs from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { parse } from 'smol-toml';

// Safe TOML root-key updater for project config files: validate TOML,
// replace only the target root assignment, and preserve comments and all other sections.
export const projectConfigKeys = ['web_search', 'model_reasoning_summary', 'model_verbosity'];
const versionOf = (text: string) => createHash('sha256').update(text).digest('hex');
export async function readProjectConfig(file: string) {
  const text = await fs.readFile(file, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  return { text, version: versionOf(text) };
}

function scan(line: string, multiline: string | null) {
  let quote = multiline;
  for (let at = 0; at < line.length; at += 1) {
    if (quote) {
      if (quote[0] === '"' && line[at] === '\\') { at += 1; continue; }
      if (line.startsWith(quote, at)) { at += quote.length - 1; quote = null; }
    } else if (line[at] === '#') return { multiline: null, comment: at };
    else if (line[at] === '"' || line[at] === "'") {
      quote = line.startsWith(line[at].repeat(3), at) ? line[at].repeat(3) : line[at];
      at += quote.length - 1;
    }
  }
  return { multiline: quote?.length === 3 ? quote : null, comment: -1 };
}

function replaceRoot(text: string, key: string, value: unknown): string {
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text ? text.split(/\r?\n/) : [];
  let multiline: string | null = null;
  let firstTable = -1;
  let found = false;
  for (let at = 0; at < lines.length; at += 1) {
    const inside = multiline !== null;
    const state = scan(lines[at], multiline);
    multiline = state.multiline;
    if (inside) continue;
    const code = state.comment < 0 ? lines[at] : lines[at].slice(0, state.comment);
    if (/^\s*\[/.test(code)) { firstTable = at; break; }
    const match = code.match(/^\s*([A-Za-z0-9_-]+|"(?:[^"\\]|\\.)*"|'[^']*')\s*=/);
    if (!match || !Object.hasOwn(parse(`${match[1]} = ""`), key)) continue;
    let end = at;
    for (; end < lines.length; end += 1) {
      try { parse(lines.slice(at, end + 1).join('\n')); break; } catch { /* continue this validated multiline value */ }
    }
    if (end === lines.length) throw new Error('Cannot locate the complete configuration value.');
    let last = scan(lines[at], null);
    for (let index = at + 1; index <= end; index += 1) last = scan(lines[index], last.multiline);
    const indent = lines[at].match(/^\s*/)?.[0] || '';
    const suffix = last.comment < 0 ? '' : ` ${lines[end].slice(last.comment)}`;
    const replacement = value === null ? (suffix ? [indent + suffix.trimStart()] : []) : [`${indent}${key} = ${JSON.stringify(value)}${suffix}`];
    lines.splice(at, end - at + 1, ...replacement);
    found = true; break;
  }
  if (!found && value !== null) lines.splice(firstTable < 0 ? (lines.at(-1) === '' ? lines.length - 1 : lines.length) : firstTable, 0, `${key} = ${JSON.stringify(value)}`);
  const output = lines.join(newline);
  return output.endsWith(newline) || !output ? output : output + newline;
}

export async function writeProjectConfig(file: string, expected: string, edits: { keyPath: string; value: unknown }[]) {
  const before = await readProjectConfig(file);
  if (before.version !== expected) throw new Error('Configuration changed since it was read. Refresh before saving.');
  parse(before.text);
  let text = before.text;
  for (const edit of edits) {
    if (!projectConfigKeys.includes(edit.keyPath)) throw new Error('Open config.toml to edit this project setting.');
    text = replaceRoot(text, edit.keyPath, edit.value);
  }
  parse(text);
  const mode = await fs.stat(file).then(stat => stat.mode, error => { if (error.code === 'ENOENT') return 0o600; throw error; });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const handle = await fs.open(temporary, 'wx', mode);
    try { await handle.writeFile(text); await handle.sync(); } finally { await handle.close(); }
    if ((await readProjectConfig(file)).version !== expected) throw new Error('Configuration changed while saving. Refresh before saving.');
    await fs.rename(temporary, file);
  } finally { await fs.rm(temporary, { force: true }); }
  return { status: 'ok', version: versionOf(text), filePath: file, overriddenMetadata: null as { message: string } | null };
}
