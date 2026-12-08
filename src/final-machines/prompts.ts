// Poly's built-in prompts (Continue, Auto-fix, Review in chat), each toggleable and editable by the user and stored as
// each CLI's own skill so everything connects natively. A skill is written only when the user enables its prompt,
// in the folder each CLI reads its user's skills from, marked so that only the
// person invokes it and it never enters the agent's own catalogue: Claude Code's `<home>/skills/<name>/SKILL.md` with
// `disable-model-invocation: true` (its commands folder being deprecated), and Codex's
// `$HOME/.agents/skills/<name>/SKILL.md` with `agents/openai.yaml`'s `policy.allow_implicit_invocation: false`, Codex's
// own mark ("the skill is not injected into the model context by default, but can still be invoked explicitly",
// codex-rs 0.167 `skills/src/assets/samples/skill-creator/references/openai_yaml.md`; `skills/src/model.rs`). The agent
// then receives the person's own command, `/<name>`, as from its terminal; a prompt that is off is no skill, and the
// action sends Poly's own words as before. Reference: Orca `settings/quick-commands/` (a named text the person edits).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PolyError } from '../contract.ts';
import { claudeHome } from '../../server/explorer.ts';

/** Each prompt: its skill's name (`poly-` and the action, as Settings › Prompts names them), what its description tells the
 *  person, and Poly's own words for it today, which a new skill starts from: Continue's (`src/brief.ts`, `continueText`),
 *  Fix setup's (`public/final-conversation/later.js`, `repairPrompt`), Review in chat's and Repair's
 *  (`public/final-checks/panel.js`, `reviewInChat`, `checksText`), and Scheduled task updates'. */
export const POLY_PROMPTS = {
  continue: { name: 'poly-continue', description: 'Poly’s Continue: carry on from where the work stopped.', text: 'Carry on from where you stopped.' },
  'fix-setup': { name: 'poly-fix-setup', description: 'Poly’s Auto-fix: find out why the project’s setup script failed and fix it.',
    text: 'This project’s setup script failed when a worktree was made for it. Find out why and fix it here: this worktree was made without running the script, and paths in the script’s output are the failed worktree’s.' },
  review: { name: 'poly-review', description: 'Poly’s Review in chat: review a pull or merge request.',
    text: 'Review the pull or merge request named after this command. Read its changes on its host, as this checkout may differ, and report what should change, with file and line references. Do not edit files or post a review.' },
  repair: { name: 'poly-repair', description: 'Poly’s Repair: fix a pull request’s failing checks, comments or conflicts.',
    text: 'Fix the failing checks, review comments or merge conflicts given after this command. Verify that the repository and checked-out branch match the pull request before editing. Fix only what this branch caused, with the smallest safe changes, and explain anything it did not cause.' },
  // The instruction an Important updates run appends to its task (`src/engine.ts`, `scheduledText`), whose result block
  // `src/schedules.ts` `scheduledResult` parses.
  scheduled: { name: 'poly-scheduled', description: 'Poly’s Scheduled task updates: say whether a scheduled run’s result is worth a notification.',
    text: 'This is a scheduled run of the task given with this message. Do the task, then end your answer with one block that says whether I should be notified: notify me of meaningful changes, finished work, failures or anything I must act on; stay quiet when nothing changed, all is well or nothing is needed from me, unless the task asks for routine updates.\n<heartbeat><decision>NOTIFY</decision><message>One short line for the notification.</message></heartbeat>\nWrite DONT_NOTIFY in place of NOTIFY for a quiet result.' },
} as const;
export type PolyPromptId = keyof typeof POLY_PROMPTS;
/** `on` where either CLI has the skill Poly wrote (`MARK`); `claude` and `codex`, which one has it, for the action that sends
 *  `/<name>` to that agent. A skill of the user's own with that name is left alone and not treated as one of these. */
export interface PolyPrompt { id: PolyPromptId; name: string; text: string; defaultText: string; on: boolean; claude: boolean; codex: boolean; files: string[] }

// Claude Code's folder first, then Codex's; `claude` says which, for its mark.
const folders = (): { folder: string; claude: boolean }[] => [{ folder: path.join(claudeHome(), 'skills'), claude: true }, { folder: path.join(os.homedir(), '.agents', 'skills'), claude: false }];
const fileOf = (folder: string, name: string) => path.join(folder, name, 'SKILL.md');
// A skill Poly wrote says so in its frontmatter, so that one of the person's own of the same name is never taken away.
const MARK = 'metadata:\n  made-by: poly';
const skillText = (name: string, description: string, text: string, claude: boolean) =>
  `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n${claude ? 'disable-model-invocation: true\n' : ''}${MARK}\n---\n\n${text.trim()}\n`;
const CODEX_POLICY = 'policy:\n  allow_implicit_invocation: false\n';
const bodyOf = (file: string): { text: string; ours: boolean } | null => {
  let whole: string;
  try { whole = fs.readFileSync(file, 'utf8'); } catch { return null; }
  const end = whole.startsWith('---\n') ? whole.indexOf('\n---', 4) : -1;
  return { text: (end < 0 ? whole : whole.slice(end + 4)).trim(), ours: end >= 0 && whole.slice(0, end).includes(MARK) };
};

/** Each prompt as it stands: on where either CLI has the skill Poly wrote, its text that skill's (Claude's first), else Poly's. */
export function polyPrompts(): PolyPrompt[] {
  return (Object.keys(POLY_PROMPTS) as PolyPromptId[]).map(id => {
    const { name, text } = POLY_PROMPTS[id];
    const [claude, codex] = folders().map(({ folder }) => fileOf(folder, name)).map(file => {
      const body = bodyOf(file);
      return body?.ours ? { file, text: body.text } : null;
    });
    const files = [claude, codex].flatMap(skill => (skill ? [skill.file] : []));
    return { id, name, text: (claude ?? codex)?.text || text, defaultText: text, on: files.length > 0, claude: claude !== null, codex: codex !== null, files };
  });
}

/**
 * One CLI's skill for a Poly prompt (`poly-<id>`), written whole, user-invoked only, as `writePolyPrompt` writes each
 * (used by Customize `write` for a `poly-` skill): the description given, else Poly's; `text` the
 * prompt, else Poly's own words. A skill of the person's own of that name is refused, never written over.
 */
export function writePolySkill(agent: 'claude' | 'codex', name: string, input: { description?: string | null; text?: string | null }): string {
  if (!/^poly-[a-z0-9][a-z0-9-]{0,60}$/.test(name)) throw new PolyError('invalid', 'A prompt’s skill is named poly- and its id.');
  const known = Object.values(POLY_PROMPTS).find(prompt => prompt.name === name);
  const text = typeof input.text === 'string' && input.text.trim() ? input.text : known?.text ?? '';
  if (!text.trim() || text.length > 20_000) throw new PolyError('invalid', 'A prompt is text, up to 20,000 characters.');
  const description = typeof input.description === 'string' && input.description.trim() ? input.description.trim() : known?.description ?? `Poly’s ${name.slice(5)} prompt.`;
  const { folder, claude } = folders()[agent === 'claude' ? 0 : 1];
  const file = fileOf(folder, name);
  const there = bodyOf(file);
  if (there && !there.ours) throw new PolyError('invalid', `${file} is a skill of your own, not Poly’s. Rename it to use this prompt.`);
  const write = (target: string, content: string) => {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const temporary = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, content);
    fs.renameSync(temporary, target);
  };
  write(file, skillText(name, description, text, claude));
  if (!claude) write(path.join(path.dirname(file), 'agents', 'openai.yaml'), CODEX_POLICY);
  return file;
}
/** That skill taken away, its folder whole; only one Poly wrote (`MARK`), any other refused. */
export function removePolySkill(agent: 'claude' | 'codex', name: string): void {
  if (!/^poly-[a-z0-9][a-z0-9-]{0,60}$/.test(name)) throw new PolyError('invalid', 'Only a prompt’s skill, named poly- and its id, is removed here.');
  const file = fileOf(folders()[agent === 'claude' ? 0 : 1].folder, name);
  const there = bodyOf(file);
  if (!there) return;
  if (!there.ours) throw new PolyError('invalid', `${file} is a skill of your own, not Poly’s, and is not removed here.`);
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
}
