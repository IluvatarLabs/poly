// Git review, PR checks/actions, PR link persistence, and file-inspection tool helpers.
import fs from 'node:fs';
import path from 'node:path';
import { actOnPr, readChecks, readComments } from '../checks.ts';
import {
  PolyError, type ChecksReading, type Engine, type GitContents, type GitPatch, type GitPatchSource, type HunkInput,
  type PrAction, type PrActionResult, type PrComment, type PrInput, type ReviewWrite, type WorkFolder,
} from '../contract.ts';
import {
  fileBlame, fileGithub, gitApplyCommand, gitContents as readContents, gitHunk as applyHunk, gitInit,
  gitPatch as readPatch, gitReviewCommit, gitReviewDisplay, gitReviewPdf, gitReviewRemote, repositoryPath,
} from '../git.ts';
import { readJson, writeJson } from '../log.ts';
import { openEditorCommand, terminalShells } from '../terminal.ts';
import { fileLocation, readText } from '../../server/explorer.ts';
import { invalid, quoted, type ChatEntry } from './engine-types.ts';
import type { SettingsService } from './settings-service.ts';

export interface GitReviewHost {
  root: string;
  settings: SettingsService;
  entry: (chatId: string) => ChatEntry;
  cwd: (entry: ChatEntry) => string;
  writeIn: <T>(chatId: string | null, write: () => Promise<T> | T) => Promise<T>;
  removeWorktree: (id: string, reason: 'archive' | 'delete' | 'cleanup') => Promise<string | null>;
  markSummaryPending: (entry: ChatEntry) => void;
}

export class GitReviewService {
  private readonly host: GitReviewHost;
  private prLinks: Record<string, string> | null = null;

  constructor(host: GitReviewHost) {
    this.host = host;
  }

  async reviewDetail(folder: WorkFolder, url: string) {
    return (await import('../checks.ts')).reviewDetail(folder, url);
  }

  async writeReview(folder: WorkFolder, input: ReviewWrite) {
    return (await import('../checks.ts')).writeReview(folder, input);
  }

  reviewInstructions(): string {
    return this.reviewPreferences().instructions;
  }

  saveReviewInstructions(text: string): void {
    if (typeof text !== 'string') throw invalid('Review instructions are text.');
    writeJson(path.join(this.host.root, 'code-review.json'), { ...this.reviewPreferences(), instructions: text });
  }

  private reviewPreferences(): { instructions: string } {
    const saved = readJson(path.join(this.host.root, 'code-review.json')) as { instructions?: unknown } | null;
    if (!saved) return { instructions: '' };
    if (typeof saved.instructions !== 'string') throw new Error('Could not read code-review preferences.');
    return saved as { instructions: string };
  }

  prLink(chatId: string | null): string | undefined {
    if (!chatId) return undefined;
    if (!this.prLinks) {
      const links = readJson(path.join(this.host.root, 'pr-links.json')) ?? {};
      if (!links || typeof links !== 'object' || Array.isArray(links) || !Object.values(links).every(value => typeof value === 'string')) {
        throw new Error('Could not read PR associations.');
      }
      this.prLinks = links as Record<string, string>;
    }
    return this.prLinks[chatId];
  }

  async attachPr(folder: WorkFolder, chatId: string, url: string | null): Promise<void> {
    const entry = this.host.entry(chatId);
    if (url !== null) await readChecks(folder, { refresh: true, url });
    this.savePrLink(chatId, url);
    this.host.markSummaryPending(entry);
  }

  /** Persists or clears a verified PR URL association for `chatId` in `pr-links.json`. */
  savePrLink(chatId: string, url: string | null): void {
    this.prLink(chatId);
    const links = { ...this.prLinks };
    if (url === null) delete links[chatId]; else links[chatId] = url;
    writeJson(path.join(this.host.root, 'pr-links.json'), links);
    this.prLinks = links;
  }

  private prCleanup(): Record<string, { url: string; folder: string }> {
    const saved = readJson(path.join(this.host.root, 'pr-cleanup.json')) ?? {};
    if (!saved || typeof saved !== 'object' || Array.isArray(saved) || !Object.values(saved).every(value => value && typeof value.url === 'string' && typeof value.folder === 'string')) {
      throw new Error('Could not read pending PR cleanup.');
    }
    return saved as Record<string, { url: string; folder: string }>;
  }

  private async finishPrCleanup(chatId: string, folder: WorkFolder, reading: ChecksReading | null): Promise<boolean> {
    const entry = this.host.entry(chatId), pending = this.prCleanup()[chatId];
    if (!pending || entry.run || !entry.worktree || pending.folder !== folder.path || entry.worktree.path !== pending.folder || reading?.pr?.url !== pending.url || reading.pr.state !== 'MERGED') return false;
    const error = await this.host.removeWorktree(chatId, 'cleanup');
    if (error) throw new Error(`Pull request merged; workspace removal failed: ${error}`);
    const saved = this.prCleanup();
    delete saved[chatId];
    writeJson(path.join(this.host.root, 'pr-cleanup.json'), saved);
    return true;
  }

  async checksReading(folder: WorkFolder, chatId: string | null, refresh: boolean) {
    const pending = chatId ? this.prCleanup()[chatId] : undefined;
    const reading = await readChecks(folder, { refresh, url: this.prLink(chatId) || pending?.url });
    if (refresh && chatId) await this.finishPrCleanup(chatId, folder, reading);
    return reading;
  }

  linkedPrComments(folder: WorkFolder, chatId: string | null) {
    return readComments(folder, this.prLink(chatId));
  }

  async prContext(folder: WorkFolder, url: string) {
    return (await import('../checks.ts')).prContext(folder, url);
  }

  async actPr(folder: WorkFolder, input: PrAction & { deleteWorkspace?: boolean }, chatId: string | null): Promise<PrActionResult> {
    input = { ...input, url: input.url || this.prLink(chatId) };
    if (input.deleteWorkspace && !['merge', 'auto-merge'].includes(input.action)) throw invalid('Workspace cleanup is chosen with a merge.');
    if (input.deleteWorkspace && !input.url) throw invalid('Name the displayed pull request before choosing workspace cleanup.');
    // The chat's own worktree, which Poly made: never a working tree its agent's session moved to (`engine.ts` `follow`).
    if (input.deleteWorkspace && (!chatId || this.host.entry(chatId).worktree?.path !== folder.path)) throw invalid('Only this chat’s managed worktree can be removed.');
    if (input.deleteWorkspace && this.host.entry(chatId!).run) throw new PolyError('running', 'Stop the turn before merging and removing its workspace.');
    const reading = await this.host.writeIn(chatId, async () => {
      await actOnPr(folder, input);
      if (input.deleteWorkspace) writeJson(path.join(this.host.root, 'pr-cleanup.json'), { ...this.prCleanup(), [chatId!]: { url: input.url!, folder: folder.path } });
      try { return await readChecks(folder, { refresh: true, url: input.url }); }
      catch (error) { throw new Error(`The provider accepted the action, but its final state could not be read. Refresh before retrying. ${(error as Error).message}`); }
    });
    let workspace: PrActionResult['workspace'] = 'kept';
    if (input.deleteWorkspace) workspace = await this.finishPrCleanup(chatId!, folder, reading) ? 'removed' : 'scheduled';
    return { reading, workspace };
  }

  async prBases(folder: WorkFolder) {
    return (await import('../checks.ts')).prBases(folder);
  }

  async createPr(folder: WorkFolder, input: PrInput & { includeLocal?: boolean; message?: string }) {
    if (typeof input.title !== 'string' || !input.title.trim() || typeof input.body !== 'string') throw invalid('Write a title and description.');
    if (input.includeLocal) await (await import('../git.ts')).preparePr(folder, input.message || '');
    const made = await (await import('../checks.ts')).createPr(folder, input);
    void readChecks(folder, { refresh: true }).catch(error => console.error('Could not refresh created PR:', error));
    return made;
  }

  gitReviewDisplay(folder: WorkFolder, query: Parameters<Engine['gitReviewDisplay']>[1]): ReturnType<Engine['gitReviewDisplay']> {
    return gitReviewDisplay(folder, query);
  }

  gitApplyCommand(folder: WorkFolder, query: Parameters<Engine['gitApplyCommand']>[1]): ReturnType<Engine['gitApplyCommand']> {
    return gitApplyCommand(folder, query);
  }

  gitReviewPdf(folder: WorkFolder, input: Parameters<Engine['gitReviewPdf']>[1]): ReturnType<Engine['gitReviewPdf']> {
    return gitReviewPdf(folder, input);
  }

  gitReviewCommit(folder: WorkFolder, input: Parameters<Engine['gitReviewCommit']>[1]): ReturnType<Engine['gitReviewCommit']> {
    return gitReviewCommit(folder, input, this.host.settings.current.forcePush === true);
  }

  async gitReviewRemote(folder: WorkFolder, action: 'push' | 'sync'): Promise<void> {
    await gitReviewRemote(folder, action, this.host.settings.current.forcePush === true);
  }

  async gitInit(folder: WorkFolder): Promise<void> {
    await gitInit(folder);
  }

  gitPatch(folder: WorkFolder, query: { source: GitPatchSource; ref?: string }): Promise<GitPatch> {
    return readPatch(folder, query);
  }

  gitContents(folder: WorkFolder, query: { path: string; oldPath?: string; source: GitPatchSource; ref?: string }): Promise<GitContents> {
    return readContents(folder, query);
  }

  gitHunk(folder: WorkFolder, input: HunkInput): Promise<void> {
    return applyHunk(folder, input);
  }

  prComments(folder: WorkFolder): Promise<{ comments: PrComment[] }> {
    return readComments(folder);
  }

  async fileBlame(folder: WorkFolder, relative: string) {
    const before = await readText(folder, relative);
    const lines = await fileBlame(folder, relative);
    if ((await readText(folder, relative)).mtime !== before.mtime) throw invalid('This file changed while Git blame was being read. Try again.');
    return lines;
  }

  async fileTerminalEditor(folder: WorkFolder, relative: string, app: string): Promise<void> {
    const file = fileLocation(folder, relative);
    if (!fs.statSync(file).isFile()) throw invalid('Choose a file.');
    const editor = process.env.EDITOR;
    if (!editor?.trim()) throw invalid('$EDITOR is not set in the engine’s login environment.');
    await openEditorCommand(`cd ${quoted(path.dirname(file))} || exit\n${editor} ${quoted(file)}`, app);
  }

  async fileGithub(folder: WorkFolder, relative: string): Promise<string> {
    fileLocation(folder, relative);
    return fileGithub(folder, relative);
  }

  async fileRepositoryPath(folder: WorkFolder, relative: string): Promise<string> {
    fileLocation(folder, relative);
    return repositoryPath(folder, relative);
  }

  terminalShells(): string[] {
    return terminalShells();
  }
}
