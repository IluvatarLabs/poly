import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { checkRelative } from '../../server/explorer.ts';

type Hunk = { oldStart: number; oldLines: number; newStart: number; newLines: number; lines: string[] };
type HeaderOptions = { includeIndex: boolean; includeUnderline: boolean; includeFileHeaders: boolean };
type Diff = {
  applyPatch(text: string, patch: { hunks: Hunk[] }): string | false; FILE_HEADERS_ONLY: HeaderOptions;
  createTwoFilesPatch(a: string, b: string, before: string, after: string, oldHeader?: string, newHeader?: string, options?: { headerOptions: HeaderOptions }): string;
};
const require = createRequire(import.meta.url);
const real = (folder: string): string => {
  const tail: string[] = [];
  let cur = folder;
  while (cur && cur !== path.dirname(cur)) {
    try { return path.join(fs.realpathSync(cur), ...tail.reverse()); } catch { tail.push(path.basename(cur)); cur = path.dirname(cur); }
  }
  return folder;
};
let library: Diff;

/**
 * Structured tool-result reader and baseline/current per-path accumulation. A file is named as
 * Codex's own turn diff names it (`core/src/turn_diff_tracker.rs`, `display_path`, at 0.167: relative to the folder where
 * it is inside it, else its own absolute path, `inferred_native_path_string`), so a file Claude edits outside the chat's
 * folder is one of the turn's changes like any other, never a reason to drop the turn's patch. Undo and Reapply apply what
 * Git can of it (`src/engine.ts`, `applyConversationPatch`).
 */
export class ClaudeTurnPatch {
  private files = new Map<string, { before: string | null; after: string }>();
  private invalid = false;
  private cwd: string;
  constructor(cwd: string) { this.cwd = cwd; }
  update(value: unknown): string | null {
    if (this.invalid || !value || typeof value !== 'object') return null;
    const result = value as { filePath?: unknown; originalFile?: unknown; content?: unknown; type?: unknown; structuredPatch?: unknown };
    if (typeof result.filePath !== 'string' || !Array.isArray(result.structuredPatch)) return null;
    try {
      const absolute = path.resolve(this.cwd, result.filePath);
      // By where the folder and the file's folder really are: a folder reached by a link (`/tmp`) holds its own files.
      const inside = path.relative(real(this.cwd), path.join(real(path.dirname(absolute)), path.basename(absolute)));
      const outside = inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside);
      const file = outside ? absolute : inside;
      if (!outside) checkRelative(file);
      const before = typeof result.originalFile === 'string' ? result.originalFile : result.type === 'create' && result.originalFile === null ? null : undefined;
      if (before === undefined) throw new Error('Claude did not report the complete pre-edit file.');
      library ||= require('./diff.cjs') as Diff;
      const after = typeof result.content === 'string' ? result.content : library.applyPatch(before ?? '', { hunks: result.structuredPatch as Hunk[] });
      if (after === false) throw new Error('Claude’s reported patch does not match its pre-edit file.');
      const previous = this.files.get(file);
      if (previous && previous.after !== before) throw new Error('The file changed between reported edits.');
      this.files.set(file, { before: previous ? previous.before : before, after });
      return [...this.files].filter(([, contents]) => contents.before === null || contents.before !== contents.after).map(([file, contents]) => {
        const a = JSON.stringify(`a/${file}`), b = JSON.stringify(`b/${file}`);
        // Git's own form: its `---` and `+++` lines follow the `diff --git` header at once. jsdiff's "Index:" and "===="
        // lines are left out (its `FILE_HEADERS_ONLY`): Git ends the header at that line, and reads a created file twice.
        return `diff --git ${a} ${b}\n${contents.before === null ? 'new file mode 100644\n' : ''}`
          + library.createTwoFilesPatch(contents.before === null ? '/dev/null' : a, b, contents.before ?? '', contents.after, undefined, undefined, { headerOptions: library.FILE_HEADERS_ONLY });
      }).join('\n');
    } catch (error) { this.invalid = true; throw error; }
  }
}
