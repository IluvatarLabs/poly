# Workspace & IDE

Poly is built as an IDE where chat is one kind of tab. Arrange chats, terminals, files, Git diffs, PR checks, and in-app browser tabs in split panes across local folders, Git worktrees, and SSH remote machines.

## Panes, tabs, and layouts

Every chat keeps its own pane layout, restored automatically when you switch back:

- **Split panes:** every pane has a **Split** button. Clicking **Split** (or pressing `⌘\` to **Split Right** or `⌥⌘\` to **Split Down**) opens a new terminal by default on a single-tab pane (change the default in **Settings › General › Split opens**). Right-click **Split** for the full split menu. Drag tabs between panes, or use `⌃⌘←` / `⌃⌘→` to move a tab to the previous or next pane and `⌃⇧⌘←` / `⌃⇧⌘→` to reorder tabs within a pane.
- **Navigate tabs & views:** step through tabs with `⇧⌘[` / `⇧⌘]` (`⌃⇧Tab` / `⌃Tab`), open a new tab with `⌘T` (or a pane's `+` button), reopen a closed tab with `⇧⌘T`, close the active tab with `⌘W`, and close other tabs with `⌥⌘W`.
- **Layout modes & window reload:** toggle the sidebar (`⌘B`), cycle workspace layouts (`⇧⌘B`), toggle Full View / maximize the active pane (`⇧⌘F`), or switch focus between the main chat and open tabs (`⌥⌘B`). Use **View › Reload Window** (or `⌘K` → `Reload Window`) to reload the window safely after prompting for any unsaved file edits.
- **Context menus:** right-click tabs, toolbar menus, or terminals for quick actions — including **Split right**, **Split down**, **Keep open**, **Rename tab**, **Pin tab**, **Pin to sidebar**, or close other/right/all tabs.
- **Chat width & jump rail:** choose **Standard**, **Wide**, or **Full** chat width globally in **Settings › Appearance › Chat content width** (or override per chat from the chat tab menu). A message jump rail along the left edge of long chats can be toggled in **Settings › Appearance › Show message jump rail**.
- **Status bar:** toggle visibility via **View › Toggle Status Bar**, or switch between **Full**, **Minimal**, and individual items (*Machine*, *Git branch & changes*, *Activity*, *Ports*, *Terminals*, *Sub-agents*, *Model & permissions*, *Context*, *Usage*) in **Settings › Appearance › Status bar**.

## Integrated terminals

- **Open and split:** press `` ⌃` `` (**View › Terminal**) or `⌘J` (**View › Toggle Terminals**) to toggle terminals, `` ⌃⇧` `` (**File › New Terminal**) for a new shell, or **File › Split Terminal** to split side by side.
- **Find & send to chat:** press `⌘F` inside a terminal to search output, and press `⇧⌘L` (**Add to Message**) to drop selected terminal output into the chat composer.
- **Open CLI directly:** run `Open CLI in Terminal` from `⌘K` to launch the active chat's CLI session in a terminal.
- **Terminal settings:** configure **Integrated terminal shell** (*Login shell* or a specific shell binary), **Where terminals open** (*Last placement*, *Bottom*, *Right*), font family and size, line height, cursor style and blinking, scrollback buffer (`1,000`–`100,000` lines), **Option as Meta**, **Copy on select**, and **Allow TUI clipboard writes (OSC 52)** under **Settings › Terminal**.

## Files, editor, and browser tabs

### Files, Markdown, folders, and built-in editor

- Open the **Files** tree with `⇧⌘E`, jump to any file with `⌘P` (**Search Files**), search across files via `⌘K` → `Find in Files`, create an untitled file with `⌥⌘N`, or jump to a line with `⌘L`.
- The built-in editor highlights code and displays images, PDFs, CSV tables, and SVGs. Select lines and run **Add Selection to Message** to send code context straight to your composer.
- **Markdown, HTML, SVG, and CSV views:** right-click any HTML, Markdown, SVG, or CSV/TSV file — locally or on a connected SSH host — to open it directly in its rendered view (**View as HTML**, **Open as Preview**, **Open as Live**, **Open as Table**) or in **Edit source**. For Markdown, switch between **Preview** (rendered reading view with headings, tables, lists, Mermaid diagrams, math, and `⌘F` find), **Live** (inline live formatting over the underlying Markdown with clickable checkboxes and styled bullets), **Split** (side by side), and **Source**. Press `⇧⌘V` to toggle between the rendered view and Source (including round-tripping between an HTML source tab and its browser tab).
- **Per-document zoom:** press `⌃=` (zoom in), `⌃-` (zoom out), or `⌃0` (reset) — or click the zoom indicator in the tab footer — to scale files, Markdown, images, PDFs, folders, and browser tabs independently.
- **File Browser tabs:** open a full **File Browser** tab from a pane's `+` button, **Split opens**, `⌘K` → **New File Browser**, or by clicking folder links in agent replies (on local Mac folders or connected SSH hosts). Sort and filter across all entries by **Name**, **Kind**, **Size**, or **Modified**, jump paths with `⌘L`, step history with `⌘[` / `⌘]`, press `Space` for live Quick Preview in a split tab, multi-select to **Attach to chat**, **Download** (remote), or **Trash**, and upload via `+ New` or Finder drag-and-drop.
- **Saving behavior:** **Auto save** is off by default (toggle in **Settings › General › Auto save**). Save with `⌘S` and **Save As…** with `⇧⌘S`. Closing a tab or quitting Poly with unsaved edits asks **Save**, **Cancel**, or **Don't Save** (`⌘D`).
- **External editors & per-type viewers:** set a default external editor in **Settings › General › Open files in**, or configure per-extension defaults (such as opening `.html` in a browser tab or `.md` in **Preview**, **Live preview**, or **Source**) under **Settings › General › File viewers by type**.

### In-app browser tabs (Mac app)

Press `⌘T` (or click a pane's `+` button → **New browser tab**), right-click a web link and choose **Open in browser tab**, or right-click an HTML file (on this Mac or a connected SSH host) and choose **View as HTML**. Each browser tab runs in its own isolated web view with no access to Poly's internals, and supports `⌘L` (address bar), `⌘R` (reload), `⌘[` / `⌘]` (back/forward), `⌘F` (find in page), and **Edit source** (`⇧⌘V`, or from the tab's right-click menu alongside **Reveal in Finder** / **Download** and **Copy path**). In the browser backup (`npm start`), HTML files preview inline inside the file tab.

## Git diffs, pull requests, and CI checks

- **Changes (`⌃⇧G`):** inspect staged and unstaged diffs (switch between **Color** and **+/−** diff markers in **Settings › Appearance › Diff markers**), stage/unstage, commit, create branches, push, and **Update** a branch or worktree directly from its base branch (`git fetch` + `git merge`, handing any conflicts to the built-in Conflicts list and **Review conflicts** flow). Configure **Branch prefix**, **Always force push** (`--force-with-lease`), or **Turn off Git diffs** in **Settings › Git & Worktrees**.
- **Checks (`View › Checks`):** integrates with your installed `gh` (GitHub) or `glab` (GitLab) CLI to inspect the active branch's pull or merge request, follow CI check runs, read comments, create pull requests (draft by default — configure **Create draft pull requests** in **Settings › Git & Worktrees**), and merge (**Merge**, **Squash**, or **Rebase** via **Pull request merge method**).
- **Start a chat on a PR:** choose **Start chat on PR…** from a project's menu, the **Checks** `⋯` menu, or `⌘K` (`Start Chat on Pull Request…`) to pick an open PR (or enter a PR number/URL), check it out into a dedicated worktree via `gh pr checkout`, and open a chat there without touching your main checkout.
- **Review & repair in chat:** from **Checks**, click **Review in chat** or **Repair** to draft the PR context and failing check logs into your composer using your customizable prompt templates (edit review guidance in **Settings › Git & Worktrees › Review instructions**). Mention issues or PRs/MRs directly in chat (`#123`, `!123`).
- **Codex `/review`:** choose whether `/review` runs in the current chat (**Inline**) or in its own thread (**Detached**) in **Settings › Git & Worktrees › Review delivery**.

## Git worktrees and project environments

Run multiple chats on the same repository without branch conflicts by starting a chat in its own detached **Git worktree**:

- Choose the starting branch (or carry uncommitted local changes from your current checkout), or switch a chat's worktree (**Switch worktree…**) back and forth between the local checkout and a worktree — on both local repositories and connected remote SSH hosts.
- Ignored files matched by `.worktreeinclude` (such as local `.env` files) are copied into new worktrees automatically.
- **Project environments:** configure a **Setup script**, **Cleanup script**, and quick **Actions** per project (saved in `.codex/poly-environment.json` in the repository). If a setup script fails, Poly lets you open a chat to diagnose and fix it.
- **Worktree lifecycle & safety:** under **Settings › Git & Worktrees**, set **Worktree root** (defaults to `~/.poly/worktrees`), toggle **Always fetch upstream before creating worktrees**, **Ask before deleting worktrees**, **Automatically delete old worktrees**, and **Worktrees to keep**, or manage existing checkouts under **Managed worktrees**. Before removing any worktree, Poly saves a Git recovery snapshot (`refs/poly/snapshots/<chat id>`) so you can restore its commits and uncommitted changes, and moves the folder to the Trash.

## Sidebar filter, Ports, Activity, Scheduled tasks, and Dictation

- **Sidebar filter & tags (`⌥⌘F`):** an always-visible filter bar at the top of the sidebar searches chats as you type and opens a filter popover for **State** (*Needs you*, *Running*, *Unread*), **Agent**, **Tags** (including *Untagged* and *Match: Any / All*), and **Scope** (*General chats only*). Switch **Sidebar tags** between **Off**, **Compact** (default: single-row `+N` tag bar and one row of rounded color squares with hover tooltips per session), and **Full** (all tags wrapped at the top and full pill tags on their own row per session) from the sidebar display menu or **Settings › Appearance › Sidebar**.
- **Ports (`⇧⌘I`):** inspect listening local ports associated with your open projects.
- **Activity (`⌥⌘U`):** filter the sidebar to chats that are running, unread, or waiting on an approval or question. Press `⌥⌘A` to jump directly to the next chat needing attention, `⇧⌘U` to toggle unread, or `⇧Esc` to clear all unreads.
- **Scheduled tasks:** manage recurring or one-shot prompts under **Settings › General › Scheduled tasks** (or `⌘K` → `Schedule work in this chat`). Opt in to **Scheduled task updates** under **Settings › Extensions › Prompts** so scheduled runs only notify you when meaningful changes or failures happen.
- **Dictation:** click the microphone beside Send (or press your dictation shortcut — **Auto** tap-or-hold, **Hold**, or **Toggle**) to dictate into any composer with a live level meter and optional live preview. Configure everything under **Settings › Voice**: local Apple Silicon Metal GPU models (`Parakeet`, `Qwen3-ASR`, `Whisper`) with **Silero VAD**, **Apple Speech** fallback, BYOK cloud APIs (`OpenAI`, `Groq`, `Deepgram`, `Aqua Voice`, `Gemini`, `OpenRouter`, custom OpenAI-compatible) or a custom command, automatic filler-word removal, personal dictionary + active project context, opt-in **AI cleanup** (free via your installed Claude Code / Codex CLI, BYOK API, or custom command, with instant **Skip**/`Esc`), and inline **Test dictation**. Right-click the microphone button to switch mics or toggle AI cleanup.

## Remote machines over SSH

Work on repositories hosted on Linux (`x64`/`arm64`) or macOS (`x64`/`arm64`) machines directly from your Mac window:

1. Open **Settings › SSH hosts** and click **Add host** (or open `⋯` → **Add from SSH configuration…** to pick an existing host alias).
2. Poly connects using your system `ssh` and `scp` with your own SSH configuration and a private OpenSSH control socket under `/tmp/poly-ssh-<uid>/`, always passing `-o ClearAllForwardings=yes` so **zero ports are forwarded**.
3. On first connection, Poly downloads a SHA-256-verified Node.js 26.7 runtime into `~/.poly/node/` and installs the matching engine into `~/.poly/engine/` on the remote host without modifying the host's system Node.js.
4. Once connected, add remote folders as projects, open remote terminals, review remote diffs, drag files onto remote chats (transferred via `scp`), and filter **Settings** by host using the host filter button beside the Settings search bar.

---

See also: [Switching agents & handoff briefs](switching-agents.md) · [Settings, providers & extensions](settings-and-providers.md) · [Shortcuts & troubleshooting](shortcuts-and-troubleshooting.md)
