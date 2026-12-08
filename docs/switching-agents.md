# Switching agents & handoff briefs

Poly's defining feature is one continuous conversation across different coding agents. When you stay with the same agent in its own session, Poly sends **nothing extra** — your prompt goes to the CLI 1:1. When you switch agents (or move into a fresh session), Poly builds a transparent, editable handoff brief so the next agent picks up right where work stopped.

## Switch manually mid-conversation

1. Open the model picker in the composer (`⌃⇧M`, or `⌃⌘M` for **Recent models**) and pick any other installed agent or model.
2. Send your next message (or continue an interrupted task).
3. The new agent joins the same thread, working folder or worktree, and history.

Under **Settings › Agents › When switching agents**, choose whether switching applies that agent's configured **Default model & effort** (**Use Settings defaults**) or leaves selection to the CLI (**Use CLI default**).

## Inspect and edit the handoff brief

Whenever your next send will carry a handoff brief, a one-line preview appears directly above the message box saying whether the chosen agent will start a new session or resume an earlier session with a delta.

Click that preview line — or open the **Brief** tab in the right panel — to inspect and edit what goes out:

- **What Poly includes in a brief:**
  - **Your notes:** persistent chat notes you wrote for every switch in this thread.
  - **The conversation:** your most recent messages, the previous agent's full last reply, and older messages matched to the words in your current request.
  - **Work done:** tool steps, file edits, command failures, and user approvals/answers (with duplicates collapsed and failures prioritized).
  - **The unfinished task:** when continuing an unfinished turn, its turn history, incomplete plan steps, changed files, and failed steps.
  - **Files the request names:** repository filenames matching words in your request as a quick starting hint.
  - **The folder now:** current working directory, Git branch, `HEAD` commit, and uncommitted `git status` summary.
  - **The whole record:** the path to the chat's read-only JSONL log so the agent can inspect anything shortened or omitted.
- **Edit before sending:** click any section in the **Brief** tab to edit it in place, then press `⌘S` or click **Save**. Click **Reset** to restore Poly's generated brief.
- **Persistent chat notes:** use the **Your notes** box at the bottom of the **Brief** tab to keep standing context (constraints, architecture decisions, or test commands) that is carried into every future switch in that chat.
- **Audit past switches:** click any switch marker inside the conversation transcript to open the exact brief that turn received.

When you switch back to an agent that already worked in the chat earlier and its session can still resume, Poly sends only a **delta** containing what happened while it was away.

## Automatic and prompted limit handoffs

When an agent hits a usage limit, rate limit, or empty API balance, Poly detects it and keeps your thread moving:

1. Open **Settings › Agents** and set **At a usage limit**:
   - **Offer to switch** *(default)*: shows a limit bar above the composer with reset timing and a one-click continue button for the next agent.
   - **Switch automatically**: immediately hands the unfinished task to the next available agent in your priority order and continues.
   - **Stop**: stops the turn without offering a switch.
2. When three or more agents (or ACP agents) are available, configure **Takeover order** to set priority and check which agents may take over.
3. Under each agent's section, set **Default model & effort** for takeovers in chats that agent has not worked in yet.

Claude Code, Codex, and Antigravity report live plan-usage windows in the status bar and in **Show Usage** (`⌘K` → `Show Usage`). Other ACP agents do not report usage upfront; Poly switches away from them when a turn error reports a usage or balance limit.

## Side chats, forks, and rewind

- **Side chats (`⌥⌘S` or `/side`):** open a lightweight side conversation branched from the current chat without cluttering the main transcript.
  - Run `/side <question>` to ask a question immediately in a side chat with the current agent.
  - Run `/side` with no text (or click a pane's `+` menu) to pick **any** installed agent for the side chat, or select text in the transcript and choose **Ask in side chat**.
  - Set where side chats open by default in **Settings › General › Open side chats** (*Right of the chat*, *Left of the chat*, *Below the chat*, *In the chat's pane*, *In another pane*, or *Where the last one went*).
- **Fork chat (`/fork` or `⌘K` → `Fork Chat…`):** create a new standalone chat branching from the current conversation, staying on the same agent or switching to another agent at the fork point.
- **Rewind (`/rewind` or `⌘K` → `Rewind…`):** browse a checkpoint timeline of earlier messages, preview the exact file changes first, and choose **Restore code and conversation**, **Restore conversation**, or **Restore code**. Rewinds can be undone until you send the next message.

## Chat-to-chat messages (opt-in)

If you want parallel chats in Poly to coordinate with one another, enable **Message other chats** per agent (Claude Code, Codex, or Antigravity) under **Settings › Agents**.

- Turning it on registers Poly's local `poly-chats` stdio MCP server in that CLI's own MCP configuration (using local files under `~/.poly/mailbox/` with mode `0700` — zero open network ports).
- Agents with it enabled can list reachable chats, read recent messages, and queue messages to other chats.
- Built-in safeguards enforce hop and loop limits, and messages sent from a lower-permission chat to a higher-permission chat are held in the target composer for your explicit approval before running.
- Agents where it is off receive nothing.

## Remote Control for Claude Code

In a Claude Code chat, type `/remote-control` (or `/rc`) to enable Claude Code's native Remote Control session so you can monitor and reply from your phone or browser. Run `/remote-control` again or click the phone indicator in the composer footer to disconnect.

---

See also: [Getting started](getting-started.md) · [Workspace & IDE](workspace.md) · [Settings, providers & extensions](settings-and-providers.md)
