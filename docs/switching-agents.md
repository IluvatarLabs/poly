# Switching agents & handoff briefs

Poly's defining feature is one continuous conversation across different coding agents. When you stay with the same agent in its own session, Poly sends **nothing extra** — your prompt goes to the CLI 1:1. When you switch agents (or move into a fresh session), Poly builds a transparent, editable handoff brief so the next agent picks up right where work stopped.

## Switch manually mid-conversation

1. Open the model picker in the composer (`⌃⇧M`, or `⌃⌘M` for **Recent models**) and pick any other installed agent or model.
2. Send your next message (or continue an interrupted task).
3. The new agent joins the same thread, working folder or worktree, and history.

Under **Settings › Agents › When switching agents**, choose whether switching applies that agent's configured **Default model & effort** (**Use Settings defaults**) or leaves selection to the CLI (**Use CLI default**).

## Inspect and edit the handoff brief

Switching agents is quiet. Whenever you want to inspect or edit what the next agent will receive, open the **Brief** tab in the right panel (or click the context indicator in the status bar):

- **What Poly includes in a brief:**
  - **Your notes:** persistent chat notes you wrote for every switch in this thread.
  - **The conversation:** your most recent messages, the previous agent's full last reply, and older messages matched to the words in your current request. Edited or rewound turns are excluded so the next agent only sees the current thread.
  - **Work done:** tool steps, file edits, command failures, and user approvals/answers (with duplicates collapsed and failures prioritized).
  - **The unfinished task:** when continuing an unfinished turn, its turn history, incomplete plan steps, changed files, and failed steps.
  - **Files the request names:** repository filenames matching words in your request as a quick starting hint.
  - **The folder now:** current working directory, Git branch, `HEAD` commit, and uncommitted `git status` summary.
  - **The whole record:** the path to the chat's read-only JSONL log so the agent can inspect anything shortened or omitted.
- **Edit before sending:** click any section in the **Brief** tab to edit it in place, then press `⌘S` or click **Save**. Click **Reset** to restore Poly's generated brief.
- **Persistent chat notes:** use the **Your notes** box at the bottom of the **Brief** tab to keep standing context (constraints, architecture decisions, or test commands) that is carried into every future switch in that chat.
- **Audit past switches:** click any switch marker inside the conversation transcript to open the exact brief that turn received.

When you return to an agent that can resume its session, Poly fills in what it missed. A generated handoff includes your notes and pinned excerpts.

## Pin an excerpt for the next agent

Select a short passage in a message or step, right-click it and choose **Pin to switch brief**. In **Brief** under **Pinned for switch**, click an excerpt to jump back to its source or click **×** to unpin it. Pins stay with the chat across handoffs. Pinning alone never sends a message.

Pin up to 24 excerpts of 2,000 bytes each. The preview tells you if any won’t fit in the 16 KB handoff section. If you saved a custom brief, **Reset** restores the generated brief with your current pins.

## Trace a change across turns

Click **Trace View** in the chat toolbar or press `⌥⌘T`. Filter by **Files** to find a change, then hover over a filename to highlight related reads and edits. Click it to hold the highlight while you scroll. Press `Esc` to clear it.

- Choose **Errors** to inspect failed steps or **Switches** to see handoffs. Click **Brief** on a switch to read what the agent received.
- While a turn runs, follow the tool activity and any reasoning the agent shares. **Stop & Rewind** stops the turn and opens the rewind choices. You choose what to restore.
- If you use SITREP, expand a session under **Agents › Sessions** and click a linked step to open it in SITREP.

## Automatic and prompted limit handoffs

When an agent hits a usage limit, rate limit, or empty API balance, Poly detects it and keeps your thread moving:

1. Open **Settings › Agents** and set **At a usage limit**:
   - **Offer to switch** *(default)*: shows a compact one-line limit bar above the composer naming the stopped agent, what reached its limit, and reset timing (when known), with one primary next action and a `▾` menu for other options.
   - **Switch automatically**: immediately hands the unfinished task to the next available option and continues.
   - **Stop**: stops the turn without offering an automatic switch.
2. When choosing the next option, Poly prioritizes the limited agent's other plans and free models first, then pay-per-token providers or the next available agent in your **Takeover order**, skipping plans that are already spent.
3. When three or more agents are available, configure **Takeover order** in **Settings › Agents** to set priority and choose which agents may take over, and set each agent's **Default model & effort** for takeovers in chats it has not worked in yet.

Claude Code, Codex, and Antigravity report live plan-usage windows in the status bar and in **Show Usage** (`⌘K` → `Show Usage`). Supported ACP agents (such as OpenCode, Kilo, and Pi) also report context usage, cost, thinking, plans, and sources; when an ACP agent hits a usage or balance limit during a turn, Poly switches away cleanly.

## Side-by-side Compare

Run one prompt across 2–3 agents or models side by side to compare approaches before committing to one:

- Type `/compare [prompt]` in the composer or click the **Compare** button in the toolbar.
- Pick 2 or 3 agents/models and choose **Isolated worktrees** (one dedicated Git worktree per agent so parallel edits never collide, optionally carrying uncommitted changes) or the shared folder.
- Each pane shows live status and diff counts as the agents work. When you are ready, click **Keep this one** on the result you want — Poly confirms before archiving any losing worktree that still has uncommitted edits, new commits, or a running turn.

## Side chats, forks, and rewind

- **Side chats (`⌥⌘S` or `/side`):** open a lightweight side conversation branched from the current chat without cluttering the main transcript.
  - Run `/side <question>` to ask a question immediately in a side chat with the current agent.
  - Run `/side` with no text (or click a pane's `+` menu) to pick **any** installed agent for the side chat, or select text in the transcript and choose **Ask in side chat**.
  - From a side chat's menu, choose **Switch worktree…** to move it to another worktree, or **Move to main chat** to promote it into a standalone top-level chat.
  - Set where side chats open by default in **Settings › General › Open side chats** (*Right of the chat*, *Left of the chat*, *Below the chat*, *In the chat's pane*, *In another pane*, or *Where the last one went*).
- **Fork chat (`/fork` or `⌘K` → `Fork Chat…`):** create a new standalone chat branching from the current conversation, staying on the same agent or switching to another agent at the fork point.
- **Rewind (`/rewind` or `⌘K` → `Rewind…`):** browse a checkpoint timeline of earlier messages, preview the exact file changes first, and choose **Restore code and conversation**, **Restore conversation**, or **Restore code**. For Claude Code turns, Rewind uses Claude Code's native file checkpoints to restore only files changed by the withdrawn turns without overwriting your own manual edits. Rewinds can be undone until you send the next message.

## Chat-to-chat messages (opt-in)

If you want parallel chats in Poly to coordinate with one another, enable **Message other chats** per agent under **Settings › Agents** — available for Claude Code, Codex, Antigravity, and compatible ACP agents.

- Turning it on connects that agent to Poly's local chat mailbox using private files under `~/.poly/mailbox/` (mode `0700`) with zero open network ports.
- Agents with it enabled can list reachable chats, read recent messages, queue messages to other chats, and move a chat to another folder or worktree of its project.
- Built-in safeguards enforce hop and loop limits, and messages sent from a lower-permission chat to a higher-permission chat are held in the target composer for your explicit approval before running.
- Agents where it is off (or agents that do not accept client MCP servers, such as Pi) receive nothing.

## Remote Control for Claude Code

In a Claude Code chat, type `/remote-control` (or `/rc`) to enable Claude Code's native Remote Control session so you can monitor and reply from your phone or browser. Run `/remote-control` again or click the phone indicator in the composer footer to disconnect.

---

See also: [Getting started](getting-started.md) · [Workspace & IDE](workspace.md) · [Settings, providers & extensions](settings-and-providers.md)
