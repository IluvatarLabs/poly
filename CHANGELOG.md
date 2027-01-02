# Changelog

All notable changes to Poly are documented in this file.
Poly follows [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.4.0] - 2027-01-01

- Active and recent downloads now appear on the left side of the bottom status bar while downloading, with a popover showing live progress, cancel, and Show in Finder controls (hidden when idle).
- Turning off **Also show pinned in list** now hides pinned chats from project lists even when every chat in a project is pinned.
- Clicking another provider icon in a side chat's model picker now switches providers instead of closing the picker.
- Rewind now tracks files changed by commands before a mid-turn quit, avoids listing renamed-and-edited files twice, and opens checkpoints and legacy compressed logs smoothly on large chats.
- Remote host updates taking over 60 seconds now complete without timing out while active, Ports stays responsive when `lsof` is slow, and large image uploads over slow SSH links no longer hold up other requests.
- Codex keeps showing the active turn's permission mode when settings change mid-turn and refreshes its default model label after `config.toml` edits; external permission changes apply right away instead of waiting up to 10 seconds, and turning off Claude's bypass mode reaches running sessions immediately.
- A paired phone can now do what Poly on your Mac does: Settings, projects, History, SSH hosts, terminals and files anywhere on the Mac. API keys, pairing and whatever opens on the Mac's own screen stay on the Mac.
- Approval buttons on a phone are ready at once.
- Poly on a phone has a new layout: Home lists chats by what they need, a chat fills the screen, and Changes, Files, Terminal and Settings are pages you swipe back from.
- On a phone, touch and hold opens the menus a right-click opens on the Mac.
- Text on a phone is larger, and follows the sizes in Settings › Appearance.
- Files attached from a phone or browser show by name in the message they were sent with, and open from it.
- A paired phone follows the Mac's choices for follow-ups, switching agents, prompts, pull requests, branch names and confirmations.
- Poly opens faster on a phone over a slow connection.
- Words typed and files attached in a side chat are kept when Poly is opened again, and go with it when it moves to the main chats.
- Words dictated on a phone appear in the message box as you speak.
- A terminal opened on a phone fits its screen, and a phone follows when the Mac resizes a terminal it is showing.
- Changing a setting (such as Default model & effort or Voice options) while scrolled down no longer jumps Settings or other scrollable views back to the top.
- Clicking a notification or menu-bar item for a side chat now opens its main chat and shows the side chat in its existing or second split pane instead of opening it alone.
- **Stuck** alerts now wait 45 minutes by default (configurable in **Settings › Notifications › Mark stuck after**, including **Never**) and stay quiet while spawned worker chats or active child processes are making progress.
- Voice AI cleanup now reuses your installed agents and **Settings › Providers** keys with live CLI model dropdowns, fast low-effort Codex defaults, per-provider model picks, and automatic ordered fallback.
- Local speech recognition adds **Cohere Transcribe 2.0 Nano**, **Cohere Transcribe 2.0**, **Moonshine Streaming Medium**, and **Granite Speech 5.0 470M**, plus installing any SHA-256-verified GGUF directly from Hugging Face.

## [0.3.31] - 2027-01-01

- Dictation now starts capturing immediately without clipping your first words, with a faster push-to-talk hold threshold.
- Scrolled-up main chats and side chats stay still when new messages stream in, turns finish and collapse, long histories roll over, approval cards arrive, or the message box changes height.
- Menus, pickers, and popovers close cleanly on a second click, stay clear of triggers and screen edges, and no longer clip off short panes or drop clicks while loading.
- Live updates and window focus changes no longer jump the sidebar, drop clicks, lose keyboard focus, collapse expanded diffs or file pages, wipe Markdown/JSON view state, or erase unsaved text in Settings.
- Split diffs keep both panes visible on wide lines, narrow Settings windows wrap cleanly, Find bars handle `Esc` everywhere, `⌘K` preserves selection across searches, and clicking a tab focuses its content.
- Mac window appearance now follows Poly's Dark/Light setting (including translucent sidebar vibrancy), relaunching preserves maximized and edge-aligned window frames, browser tabs keep focus for Find, and contrast and focus outlines meet accessibility standards across all 88 themes.
- Every chat now shows one clear state (**Needs you**, **Failed**, **Stuck**, **Working**, or idle) consistently in the sidebar, status bar, menu bar, and on your phone, with a blue dot beside the time for unread replies.
- **Activity** groups chats under Needs you, Problems, Unread, and Working; **Stuck** marks a chat silent for 15 minutes.
- Mac alerts now cover approvals, questions, failures, stuck chats, finished chats, and Claude's own messages, with a new Settings › Notifications page, Dock badge count for chats needing you, away-only phone alerts, a one-time notice when macOS alerts are off, and fewer small corner toasts.
- Dictation with **Auto-send after dictation** enabled now sends automatically even if you switched tabs, panes, or sessions before transcription finishes, without a redundant "Dictation added" notice.
- Narrow composers no longer overflow while recording dictation.
- Rearranging, opening, or closing tabs in a scrolled tab strip preserves the strip's scroll position.
- Switching sessions or reloading restores any number of split panes, tab layouts, and custom widths.
- Chats can message each other without a cap by default (**Settings › Agents › Stop chats messaging each other** sets a limit), and finished sub-agents move to **Archived** after 24 hours or when their chat is archived.
- Multi-selected sidebar rows and rounded cards render cleanly without curved left accent stripes.
- Force-stopped worker chats stay stopped, and worker completion notices survive crashes and rate limits.
- Quitting or updating Poly while chats are working asks whether to resume them on reopen (on by default, synced with **Settings › General** and **Update now…** for SSH hosts), and chats cut by a crash or while waiting on you show a one-click **Resume** strip in the sidebar.

## [0.3.30] - 2026-12-30

- **Update now…** no longer says nothing is running on a host it can't reach, and no longer reports a failure when the host has already updated.
- Downloads go to the exact folder you chose, even when its name ends with a space.
- A message is no longer sent or queued twice when the connection drops before Poly hears back, and it leaves the message box once it has arrived.
- A new chat's first message stays with that chat if Poly reloads while sending it.
- Long live output from Pi no longer slows down every other chat.
- Words printed right after an image dump, and the titles in some tool results, are no longer dropped from the log.
- When Claude's default permission mode changes outside Poly, running chats on **CLI settings** use the new mode from their next message.
- "Allow for this session" approvals in Claude chats survive a change of Claude's default mode in Settings.
- Antigravity chats on **CLI settings** stay out of Plan once you approve a plan, stay in it after `/plan`, and show the mode they are in.
- Chats and files on an SSH host keep loading on a slow connection instead of failing after 30 seconds.
- **Not responding** no longer shows on a host that is only slow, and clears as soon as the host answers.
- A host's chats come back to the sidebar after it stalls while Poly starts.
- **Make side chat of…** no longer shows an error and names new chats from their first message.
- A chat attached to another project's chat keeps its own project's folders, and returns to its project when moved back.
- Deleting a chat says when its side chats will be deleted too.
- Settings no longer shows NOCA Controllers as found when their token can't be used.

## [0.3.29] - 2026-12-29

**SSH hosts**
- Settings › SSH hosts, and hovering a host in the sidebar or status bar, now show which version of Poly runs there.
- **Update now…** updates Poly on a host without waiting for its work to finish, after saying what it will stop.
- Usage polling now runs only for the active chat's host and agent while the Usage panel is closed, eliminating unnecessary remote host wakeups and polls.
- Remote SSH hosts now show **Not responding** with one-click **Force restart…** when a remote engine stalls (including while a message is sending), time out hung reads without dropping SSH, and avoid false warnings during slow moving uploads.

**Computer Use & NOCA**
- Settings › General › Computer & Browser Use now includes one-click machine selector chips (This Mac and connected SSH hosts) so remote computer use can be configured directly on each host.
- NOCA Controllers now auto-discovers loopback `~/.noca/service-auth-token`, `~/.noca/ca.pem`, and `~/.noca/config.env` without requiring engine restarts, and can be enabled for ACP agents as well as Claude Code, Codex, and Antigravity.

**CLI Settings Sync**
- Changes to CLI default permissions and settings now retire idle Claude, Codex, and Antigravity workers, refresh open composers and Settings immediately, respect worktree `.claude/settings.local.json`, keep Claude `bypassPermissions` working under **CLI settings**, re-read Codex `config.toml` live on resume/revert, sync Antigravity's full 5 modes (`Accept edits` and `Plan` included), and stop cross-contaminating per-agent model/effort defaults.

**Performance & Large Chats**
- Raw base64, image, and binary blobs in tool and command output (including Codex shell commands and stringified Claude `Read` image payloads) are now stripped everywhere across live streaming, writes, legacy reads, and streamed forks/copies while keeping all plain text, reasoning, and commands intact.
- Forking, continuing, side chats, and agent transcript exports now stream in 256 KB chunks instead of buffering gigabytes in memory, and provider/binary/port probes cache lookups and avoid unnecessary sync disk I/O.

**Files & Downloads**
- Downloads now open the macOS Save dialog by default (across remote SSH files, browser tabs, and Markdown exports), with a **Save downloads to folder** toggle and folder picker in Settings › General to save directly instead.
- Clicking image or PDF links inside CLI folders (such as Antigravity's `brain/` artifacts and scratch images) now opens them read-only instead of showing a write-refusal error.

**Chats & Side Chats**
- Right-clicking any chat (main or side chat) now offers **Make side chat of…** / **Move to side chat of…** to attach or reassign it as a side chat of another main chat on the same machine while keeping its own conversation history and working folder intact.
- **Message other chats** in Settings › Agents now works for connected remote SSH hosts and ACP agents (resolving remote `~/.poly/{node,engine}/current` paths automatically).
- A message from another chat now reaches a working agent during its turn instead of waiting for the turn to end.
- Clicking between split chats (including composer padding, conversation bodies, and tabs with minor pointer movement) now registers reliably on the first click without leaving focus stuck in the other pane.

**Composer**
- Stop now stays in its own button beside Send instead of replacing Send in place, preventing accidental stops from double-clicking Send.
- In-flight messages stay visually distinct (**Sending…** / **Waiting for \<host\>…** / **Saving…**) until persisted on the server, and reloading or switching chats mid-send preserves attached images.

## [0.3.28] - 2026-12-26

**Performance & Large Chats**
- Tool results that return images (such as Claude reading screenshots) now store a compact summary in Poly's chat log instead of raw base64 payloads, preventing chat logs from growing to hundreds of megabytes.
- Opening or indexing large chats now runs asynchronously in small chunks without blocking the engine, so terminals, typing, Git, and other chats stay responsive even on 300+ MB existing chat logs.
- Opening a terminal or running Git operations in a chat no longer triggers a full chat-log scan.

**Chats & Tabs**
- Main and side chats stay pinned to the latest message when opening or closing a side-chat split, resizing panes, switching tabs, or reconnecting over SSH, while keeping your scroll position anchored when reading earlier messages.
- Archiving or deleting the open chat now shows a subtle theme-matched loading state while an uncached neighbor chat loads instead of flashing blank, while keeping the neighbor's draft intact and Undo instant.
- Closing a tab now returns to the most recently used tab in that pane instead of always jumping to the tab on the right.

## [0.3.27] - 2026-12-25

**History**
- History now refreshes the installed CLI list on each query so agents installed or reinstalled after Poly (or a remote SSH engine) started — such as Antigravity CLI — appear immediately without restarting.

**Browser Tabs**
- Typing a remote file path (`/…`, `~/…`, or pasted in quotes) into any browser tab inside an SSH chat now opens that file on the remote host instead of failing locally or searching the web.
- Trackpad pinch-to-zoom now works in browser tabs, and `⌘0` resets pinch magnification alongside page zoom.
- Clicking inside a split-pane browser tab updates active tab focus so `⌘+`/`⌘-`/`⌘0` zoom the browser tab instead of the chat, even when an internal web subview holds focus.
- `⇧⌘T` now reopens the last closed tab while inside a browser tab (restoring its zoom), and right-clicking a tab now includes **Reopen closed tab**.

**Chats**
- **Restore code and conversation** and **Restore code** in the Rewind menu are now grayed out when no code changes exist to rewind.

## [0.3.26] - 2026-12-25

**Rewind**
- Rewinding a chat with multiple Claude sessions no longer alters files that were not shown in the preview, and skips Claude's restore when Git covers every file.
- Files you created between turns and an agent later edited or deleted are restored cleanly instead of being dropped or listed twice.
- Forking a chat after Claude enters a worktree no longer rewinds files in the original chat's worktree.
- Rewinding works in repositories with missing Git filters, refreshes the Changes pane after a code-only rewind, and keeps Redo available after undoing a deleted chat.
- Concurrent rewinds in the same checkout are blocked, and Rewind refuses to proceed if files changed while the preview dialog was open.

**Claude & Chats**
- Leaving Bypass permissions no longer auto-approves safety checks while the new mode is taking effect.
- Picking Manual (or pressing ⇧Tab from Auto) after a "for this session" approval now returns Claude to Manual immediately.
- Inline images and sent files now show in History tabs and standalone reopened side chats, while CLI session stores are blocked from raw image reads.
- Opening an archived local chat while viewing a remote SSH project no longer fails with a 404.

**Remote, Restart & Dictation**
- SSH hosts with an open idle chat terminal no longer drop and reconnect every 10 minutes while waiting for an update.
- Force Restart no longer hangs if a background process keeps output pipes open, or races on a second click.
- Malformed output from Claude dictation cleanup can no longer crash Poly.
- Error notices and reconnect retries recover cleanly, and cleared plugin caches no longer reappear from disk.

## [0.3.25] - 2026-12-24

**Claude**
- Messages Claude writes to you while it works no longer end up under its thinking, or go missing in History and a sub-agent's tab.
- Pictures and files Claude sends you with its own tool show in the chat, where only the tool's line did.

**Chats**
- A picture outside the project's folder shows in a reply, where only a link did.

## [0.3.24] - 2026-12-24

**Chats**
- **Never ask in Bypass permissions**, in Settings under Claude Code, approves the deletions Claude Code still asks about in that mode. It covers every machine.
- A command your own ask rule or hook covers still asks, even when it also deletes something.
- Right-click any message, yours or the agent's, for **Rewind to here**. **Rewind chat…** is in the chat's menu.
- **Restore code and conversation** can be picked at every message, where it was often grayed out.
- Rewind puts back the files the chat's agents and sub-agents edited, in any Git folder of the project.
- Other files changed since then, by a command, by you or in another chat, are listed with a tick box, those changed during the chat's turns first. They stay unless you tick them.
- In a folder without Git, and for files Git ignores, only Claude's own edits go back.
- Rewind works after Claude enters a worktree, and in a forked chat for messages from before the fork.
- Rewinding a long chat in a large repository takes seconds.

**Stuck chats**
- An approval card stays on screen when you reopen a chat whose host is slow to answer.
- A reply typed while a host is silent is sent once, as soon as it answers.
- One silent host no longer holds up your other chats.
- **Poly is not responding** clears by itself once Poly is back.

**Running work**
- Cancelling, editing or rewinding a message no longer stops the commands and sub-agents Claude already had running, unless you go back past a compaction.
- Changing account, permission mode or effort no longer stops running work.
- Claude Code allows a change to Bypass permissions only where it was started with them. While Claude has work running, a message sent after that change says so, and the work goes on. Send it again once that work ends.
- In a Claude chat, a stricter permission mode picked just after you send a message applies to that message.
- A failed account check is no longer taken for a new account.

**Force restart**
- **Force restart…** in a chat's menu gets a stuck chat working again, on this Mac or an SSH host. It replaces **Restart session** and **Force quit agent**.
- If Poly itself stops answering, the same button restarts it, after saying what will stop.
- When only the connection to an SSH host has failed, it reconnects and nothing there stops.
- One frozen SSH host no longer leaves the sidebar empty.

**Busy or slow disks**
- Chats keep going: approvals show, and replies send.
- Connecting to a slow SSH host works the first time.
- **Continue in Poly** no longer makes a second chat of the same session.

**Every agent**
- Signing in again or changing account no longer starts a new session: the chat goes on where it was.
- A message your own hook blocked is never passed to another agent. The chat shows it was blocked.
- A message sent just as a turn ends starts the next turn.
- **Default** goes back to the agent's own model or effort, also after a restart.
- SSH hosts start agents with your shell's full environment.

**Claude**
- **Default** shows the model and effort Claude really uses.
- A hook that fails says so where it happened.
- `/compact` is no longer repeated as a request to the next agent.

**Codex**
- Speed, reasoning summary and plan effort follow Codex's own defaults.
- Editing a message and then stopping keeps the thread.
- Going back past a stopped turn removes what came after it.

**OpenCode and Kilo**
- Questions show as cards.
- Sub-agents and background commands are listed and can be stopped.
- Replies to your own commands, and work the agent starts itself, always appear in full.
- Stop works during any run and keeps the last words.
- A chat no longer stays "working" while a dev server is open.

**Antigravity**
- Usage limits, refused sign-ins and other errors show as errors, not as finished turns.
- Edits, going back and forks keep its session.
- Questions show as cards.
- Background commands are listed, each with its own output.

**Other agents**
- Side chats and forks work in Kimi, Mistral Vibe, Junie, Autohand and siGit.
- **Plan**, **Read only** and **Full access** use each agent's own modes where it has them.
- Command output shows in CodeBuddy and Pi.
- Copilot's failures show as failures.
- Waiting to retry shows in Qwen, OMP, Mistral Vibe, Grok and CodeBuddy.
- **Open in terminal** works for Kimi and OMP.

## [0.3.23] - 2026-12-23

- A connected SSH host now gets Poly's update as soon as its work is done.
- An SSH host with an update waiting says **Updates when idle**.
- **Restart session** in a chat's menu ends its agent, even a hung one. Your next message starts it again where it was.
- AI cleanup of dictation can no longer put its own remarks in your message.
- AI cleanup no longer repeats text already in the message box.
- AI cleanup by Claude is faster: it no longer reads your `CLAUDE.md` or runs your hooks.
- AI cleanup with your own instructions cleans a dictated question instead of answering it.
- Clicks in Settings land, and its model menu stays open, while the page is still loading.
- When Claude Code stops without giving a reason, the chat says so in plain words, and says when the disk is full.

## [0.3.22] - 2026-12-23

- Group pinned chats by tag, with your own order inside each tag.
- A pinned project now shows in Pinned as a whole folder.
- **Show tags** is now one setting for every row.
- A forked chat shows a fork icon that opens the chat it came from.
- Right-click any message to fork the chat from there.
- Compare agents from the message box, the model menu or an earlier prompt.
- Set a default effort for new chats on each agent.
- Claude's Fast speed now shows when a chat uses your default model.
- A chat says when Claude can't run Fast, such as when you're out of usage credits.
- With Claude Code's `CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS` set, Bypass permissions no longer asks about removals inside longer commands.
- Chat titles get more room in Compact pinned rows.
- Compact pinned rows show all of a chat's tags.
- Dictated text goes to the chat you spoke in, even if you switch chats.
- **Retry** on a failed message always acts in the chat it belongs to.
- **Retry** keeps a message's pictures.
- Editing an earlier message no longer leaves a chat stuck on "No message found" after Claude compacts it.
- Dictation works with a MacBook's lid closed: it uses another connected microphone.
- Dictated text appears about twice as fast with AI cleanup by Claude.
- Start the next dictation while the last one is still being cleaned up.
- Holding the dictation shortcut no longer stops the recording by itself.
- Notices no longer cover the microphone and Send buttons.
- The dot on a chat that is ready is now blue and always in the same place.
- Tag marks are rounded squares, like Color marks.
- A pinned chat's remote machine is shown at the right.
- Clicks on sidebar rows, tabs and lists are no longer lost while chats are working.
- Web pages stay loaded when you switch chats.
- Drag the divider beside a web page to resize it.
- Menus and tooltips appear over a web page without a delay.
- A chat reopens at the same place when you leave it right after sending.
- Scrolling up in a long chat is smooth: the text no longer jumps, even while a reply is being written.
- Moving a file to the Trash or renaming it no longer closes a file of the same name in another chat.
- **Discard changes**, **Abort** and **Delete** act on the project you asked in, even if you switch chats before you confirm.
- A half-written comment on a diff stays when you leave Poly's window.
- Each project keeps its own commit message, and ⌘⏎ amends when Amend is on.
- Copy full transcript includes your answers to an agent's questions.
- A chat on another machine stays on screen when the connection drops for a moment.
- A message sent during such a drop goes once the connection is back.
- Switching between chats on another machine no longer flickers.
- OpenCode, Kilo and Pi settings files keep their comments when edited.
- Saving a download over an existing file replaces it, and the old file goes to the Trash.
- The app is 100 MB smaller.

## [0.3.21] - 2026-12-22

- The sidebar no longer flickers on hover, and its + button keeps working while a chat is working.
- The model menu selects the model you click, not the one below it.
- Menu counts, like a tag's number of chats, line up at the right.
- With Claude Code's `CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS` set, Bypass permissions no longer stops to ask before risky removals.
- Archive and unarchive Claude sessions from History.
- Open Folder accepts a full path pasted or typed after the suggested folder.
- Errors now appear as red notices that stay on screen longer.
- Customize keeps your settings files' permissions.
- Sub-agents in ACP agents are no longer cut off after 10 minutes.
- Turning off Tailscale access now tells you if it failed.
- Dictation switches to another microphone when yours disconnects, instead of stopping.
- Long dictations that repeat are split and transcribed instead of failing.

## [0.3.20] - 2026-12-22

- Fixed **Install failed** when connecting to an SSH machine that has no CMake.
- Fixed Poly hanging with a CoreAudio error when dictation started or the microphone changed, and lag while AirPods are connected.
- **Settings › General › Large file threshold (MB)** (default 100 MB) sets when remote files ask before opening and when the editor turns off syntax highlighting and word wrap.
- **Mark agents by** now offers **Tag** (a pie of up to four tag colors) and **None** alongside Logo and Color.
- **Settings › Voice › Auto-send after dictation** sends your message as soon as dictation finishes (off by default).
- Remote Access pairing QR codes now work with longer addresses.

## [0.3.19] - 2026-12-22

- Reorder the **General** folder and drag other folders above or below it in the left sidebar.
- `poly://threads/<id>` links are now detected and clickable in messages, inline code, and terminals (`⌘`-click), opening active, side, and archived chats.
- **Move to project…** now lets you choose between moving the session to the target project’s folder or keeping its current folder and adding it to the target project.
- New split tabs now divide the available center width evenly (50/50, 33/33/33) while accounting for an open right sidebar.
- Switching accounts in Antigravity, Codex, or Claude now resets warm sessions automatically so you can resume chatting immediately without rewinding.

## [0.3.18] - 2026-12-22

- **File Browser** is now a first-class tab in the `+` New Tab menu, **Split opens**, and `⌘K` (**New File Browser**), supporting side-by-side browser tabs on local and remote SSH hosts.
- Sort and filter folders server-side across all entries by **Name**, **Kind**, **Size**, or **Modified**, with **Folders on top** and **Show dotfiles** toggles, a remote host indicator, Back/Forward (`⌘[`/`⌘]`), and an inline editable path bar (`⌘L`).
- Navigate files with Finder-style selection, keyboard shortcuts (`↑`/`↓`, `Enter` to open, `Space` for live Quick Preview in a split tab, `F2` to rename, `⌘⌫` to Trash), a contextual Selection Bar (**Attach to chat**, remote **Download**, **Copy paths**, **Trash**), and drag-and-drop or `+ New` uploads (including Mac-to-SSH uploads).
- Click any agent header in the **Usage** panel (or chat-box usage popup) to inspect account, plan, auth status, countdown reset times, and direct Sign in / Switch account / Sign out actions.
- **Edit project** now lets you choose between custom **Icon** (6 shapes × 8 colors) and a searchable **Emoji** picker with live preview, and **Sidebar Display** adds an **Agent icons** toggle alongside refreshed green unread dots and compact tag pills.

## [0.3.17] - 2026-12-22

- **Settings › Voice** replaces the old dictation toggles with a dedicated Voice page for microphones, Auto/Hold/Toggle shortcuts, speech engines, fallbacks, personal dictionary, and inline **Test dictation**.
- Dictation now runs locally on Apple Silicon Metal GPU using on-device GGUF speech models (Parakeet Unified EN with live preview, Parakeet TDT v2/v3, Parakeet Ultra, Qwen3-ASR, Whisper Large v3 Turbo, and Whisper Tiny) with Silero VAD silence filtering, automatic reuse of existing Handy/Hugging Face models, and external `.gguf` linking.
- Choose your primary and fallback speech engine across Local models, macOS Apple Speech (with noise reduction off by default and project vocabulary context), BYOK cloud APIs (OpenAI, Groq, Deepgram, Aqua Voice, Gemini, OpenRouter, or any OpenAI-compatible server), and custom shell commands.
- Dictation now strips filler words (`um`, `uh`, stutters) and applies your personal dictionary and active project context automatically, with opt-in **AI cleanup** (free via your installed Claude Code or Codex CLI, a BYOK API, or a custom command) and instant **Skip**/`Esc` fallback.
- Non-blocking Codex hook warnings no longer open blocking Review hooks popups; real hook errors show Retry and Dismiss cleanly.
- Running cross-harness sub-agents now appear nested under their parent chat in the left sidebar by default.

## [0.3.16] - 2026-12-21

- Fixed scheduled task restart recovery so interrupted runs pick up their saved chat state cleanly.
- Fixed Codex Plan mode (`⇧Tab`) announcements in side chats.
- Live Computer Use viewer now loads directly without a separate UI runtime bundle.
- Simplified theme loading, side-chat controls, and the native `poly-chats` helper to reduce overhead and improve reliability.

## [0.3.15] - 2026-12-20

- Chat-to-chat messages (`Message other chats`) now deliver automatically across machines and permission modes without holding for a manual Send click.
- **NOCA Agent** can now run as an ACP harness in Poly.

## [0.3.14] - 2026-12-20

- **NOCA Controllers MCP** (`Settings › General › Computer & Browser Use`): connect Claude Code, Codex, and Antigravity directly to standalone NOCA HTTPS controllers (desktop, browser, and terminal) on Linux, Windows, macOS, and remote SSH hosts without Docker.
- Remote SSH hosts now maintain stable `~/.poly/engine/current` and `~/.poly/node/current` links so saved MCP tool paths keep working across engine and Node updates.
- Phone-first layout on narrow Remote Access screens: Inbox Home, sticky approval jump pill, and full-screen Diffs, Files, and Terminal sheets.

## [0.3.13] - 2026-12-20

- Pairing a remote device now asks you to confirm a 6-digit code on this Mac before the device connects.
- Paired remote sessions stay within each project's folder and no longer access Mac-only settings, credentials, Computer Use or host terminals.
- Remote and mobile approval cards pause briefly before accepting a tap to avoid accidental approvals.
- In Trace View, shortcut tooltips update right away when keys change, and filter buttons keep keyboard focus when toggled.
- In Trace View, the text-selection bar and locked related-turns bar stay steady while an agent streams a reply.
- In the **Agents** panel, row **Stop** and **⋯** controls are reachable by keyboard and elapsed times update without moving focus.

## [0.3.12] - 2026-12-20

- **Keyboard Shortcuts** is now its own Settings tab, separate from **Appearance**.
- Shortcuts are grouped into categories (Chats, Composer & Dictation, Tabs & Panes, Navigation & Panels, Files & Editor, Terminal, Projects, and App & Workspace).
- Clicking a shortcut opens a live **Shortcut Recorder** dialog that highlights keys as you press them, lets you clear or reassign conflicts, and suspends Mac menu shortcuts during recording.
- Bind **Long press** shortcuts (0.35 s hold), including standalone modifier keys like Right ⌥.
- **Sidebar tags** now live on their own dedicated row per session with **Off**, **Compact** (default: single-row `+N` tag bar + one row of rounded color squares with hover tooltips), and **Full** (all tags wrapped at top + full pill tags per session) modes.
- **Compare** is now a first-class labeled button in the top tab bar and in the `+` New Tab menu.
- Side chats, History sessions and sub-agent chats now have the Dictate button and support keyboard dictation in place.
- Compare agents from the model menu: turn on **Compare agents**, tick 2 or 3 models, and send to run them side by side.
- In Trace View, hover over a file, retry or agent switch to mark related turns, or click to step through them across the chat.
- In Trace View, select text on a card to add it to the chat, ask in a side chat, or pin it for agent switch from the selection bar, right-click menu or Command Menu.
- Chats with pinned excerpts show a chip under the message box to review, jump to or unpin them; side chats carry their parent chat's pins.

## [0.3.11] - 2026-12-20
- Remote Access now binds to this Mac and Tailscale only; plain-HTTP Wi-Fi access is removed.
- Turning Remote Access off is instant, and quitting Poly removes its Tailscale route.
- Revoking a paired device immediately stops its active transfers, and stalled remote connections are dropped before they use up memory.
- Wrong pairing codes slow down retries instead of canceling the active QR code.
- Phone notifications pause while you are viewing that chat, and narrow phone screens keep the model name readable.
- Sign in, swap accounts, set up providers and install agent CLIs on SSH hosts directly from **Settings › Agents**, without opening a project.
- Remote SSH headings in **Settings › Agents** show the active account and plan.

## [0.3.10] - 2026-12-19

- **Trace View** (`⌥⌘T` or **View › Toggle Trace View**) shows tool calls, errors, agent switches, messages sent while the agent works and any reasoning it shares; click its counts to filter.
- Trace View is fully optional: with it off, chats look and work as before.
- In Trace View, hover over a file or agent switch to highlight related turns on the message rail.
- In Trace View, right-click selected text to pin it to the switch brief.
- With Trace View on, open linked steps in SITREP from the **Agents** panel.
- Changed Codex plugin hooks can be approved from the chat or Customize → Hooks.
- Hook approvals take effect in open chats.
- Pair a phone or browser with your Mac in **Settings › Remote Access**.
- Get optional phone notifications when a turn finishes or needs attention.
- Unread chats stay in sync across paired devices.
- Check agent usage on an SSH host before adding a project.
- Chats and terminals on a Debian or Ubuntu SSH host keep running after you quit Poly, without `loginctl enable-linger`.
- A remote chat on a Linux host that is still running from the previous version keeps the old behavior until it is idle and Poly replaces its helper.
- Scrolling up in a chat while a reply is being written no longer jumps back to the bottom.
- Scrolling up through a long chat keeps the text still while earlier messages load.
- The Command Menu lists each command with a shortcut once.
- Codex hooks no longer fill a chat with "Completed" lines. A hook that blocks, fails or has a message shows where it ran.
- A command such as `/context` typed while Claude works now waits, then shows after Claude's reply.
- A reply you could see when you sent a message mid-turn stays in view.
- When Claude's auto mode can't check an action, Claude asks you instead of refusing it.
- A Claude turn ends when Claude's reply does, even while a background agent it started keeps working.
- **Stop** no longer ends Claude's background agents. Stop them from the **Agents** panel.
- When a Claude background agent finishes or is stopped, the chat says so above Claude's reply, as the terminal does.
- A sub-agent that keeps working after its turn shows above that turn's last reply, in Claude and Codex chats.
- A Claude agent moved to the background by **Send now** shows as working until it finishes, then shows its result.
- Claude chats show forms and sign-in links from MCP servers.
- Forms from MCP servers show the server's own message, in Claude and Codex chats.
- A form an MCP server asks for between Claude turns shows in the chat and no longer ends in a failed turn.
- A web search moved to the background by **Send now** says so instead of showing as finished.
- Rewind counts every message that will leave the conversation, including ones sent while the agent worked.
- Start **Compare agents** from the model menu or **File › Compare Agents…** (`⌥⌘C`).
- Compare from a new chat no longer offers to fork the previous chat.
- **Compare agents** from a new chat (`⌥⌘C`, the header button or `/compare`) starts with the agent picked in its box.
- Switching back to a chat shows it at once, on your Mac or another machine.
- Clicking a chat on an SSH host stays quick while images or files are loading.
- Reopening a large chat on an SSH host is faster.
- Leaving a chat before its images load stops downloading them.
- ⌘+, ⌘− and ⌘0 zoom only the tab you're in, and each tab remembers its zoom.
- ⌃+ and ⌃− zoom a chat when no document is on screen.
- Zoom the whole window with ⌥⌘=, ⌥⌘− and ⌥⌘0 (**View › Zoom Window In / Out**).
- The status bar shows a tab's or the window's zoom when it isn't 100%; click it to reset.
- Poly uses much less CPU while idle.
- Closing terminals and Settings no longer leaves memory behind.
- Message other chats runs in Poly's own helper, using about 11 MB per agent instead of about 80 MB. Switch older setups in **Settings › General › Computer & Browser Use**.

## [0.3.9] - 2026-12-15

- Long chats open faster and use less memory.
- **Open Anyway** now works for large remote HTML and PDF files.
- Codex remembers **Persistent** on supported models.
- Agent defaults sync across machines. Credentials stay on each machine.
- Fixed drag and drop in the sidebar, Files and tabs.
- Computer Use stays stopped when a usage limit resets.

## [0.3.8] - 2026-12-14

### Added
- **Chat style (`Bubbles`, `Plain`, `Terminal`).** Settings › Appearance & Keys › Chat style (and `⌘K` `Chat Style: …`) switches conversation rendering between the default right-aligned bubbles, a bubble-free full-width stream with turn hairlines (`Plain`), and a monospace TUI-inspired layout with a tinted `❯` prompt band and square composer (`Terminal`) without changing theme colour tokens.
- **CSS snippets (`~/.poly/snippets/`).** Settings › Appearance & Keys › CSS snippets follows Obsidian's snippets convention with **Open folder** (creating the folder and seeding an `AGENTS.md` contract of stable tokens and selectors), per-file live toggles, **Reload** without restarting, and `⌘K` **Disable CSS Snippets** / **Reload CSS Snippets** (plus `?no-snippets=1` safe mode).
- **Searchable installed font pickers.** UI, Content, Code, and Terminal font fields keep free-text stack entry and add a searchable picker populated from macOS installed font families (`NSFontManager`) with live typeface previews (falling back to curated presets in the browser backup).
- **Settings machine scope and multi-machine sync.** When SSH machines are configured, Settings adds a sidebar scope selector (**All machines**, **This Mac**, or any connected host) and a persistent **Editing:** header banner. Shared settings (agent order, start defaults, hidden agents/models, custom harnesses, tags, limit handling, worktree retention, and history cleanup) sync automatically to connected remotes while respecting per-machine overrides (**Reset to shared** / **Push to all**), machine-local paths gain **Apply to all**, and Settings › Providers now renders cleanly for remote hosts.
- **Compare v2.** Multi-agent Compare adds default-on broadcast follow-ups (`⇧⌘⏎` one-shot invert), a composer-parity setup dialog with image and remote file uploads, **Compare from here** on completed replies, and clean diff refresh on save.
- **Durable remote SSH engine.** Remote machines run a detached holder process over a local Unix socket (`systemd-run --user` on Linux where available) so running turns survive SSH drops, laptop sleep, and app quit, with wake-watch reconnection, numbered event replay, and idempotent send recovery.
- **Managed worktree cleanup, JSON Tree viewer, and Freehand agent.** Settings › Git & Worktrees detects merged, squash-merged, and conflicted managed worktrees with 1-click **Clean up N merged**; `.json`, `.jsonl`, and `.ndjson` files open in a lazy collapsible Tree viewer (`⇧⌘V`, configurable in Settings › General › File viewers); blocking approval cards guard against accidental clicks during arrival or card shifts; and Freehand joins the built-in ACP roster.

### Changed
- **Deprecate Cursor CLI harness in favor of Grok Build.** Removed the deprecated Cursor CLI entry from the agent roster (keeping Cursor IDE "Open in" integration and historical chat marks intact) and surfaced Grok Build in onboarding.
- **Faster ACP streaming, model refresh, and OpenCode/Pi reliability.** Chat logs write immediately with 100 ms grouped `fsync` (flushed before reads, delete/discard, and exit), ACP tool diffs defer Myers diffing to call completion with per-path caching and O(N) whole-file patches for Undo/Reapply, worker IPC coalesces rapid text/thought chunks (16 ms), live chat polling caches log derivation by sequence number, OpenCode 2.x key reads reuse a single temporary server instead of booting two, explicit Refresh clicks bypass burst deduplication (`force=1`), slow `wait=1` model reads cap at 30 s and push `agent-lists` SSE when settled, and Pi surfaces empty-model stderr notices cleanly.
- **OpenCode 2.5+ and cross-harness sub-agent parity.** Handles OpenCode 2.5.1's `opencode/session/child_update` lifecycle and streaming updates, reports live `'waiting'` state when a child holds a permission request, preserves sub-agent tabs across pending-to-session ID promotion, supports offline OpenCode/Kilo sub-agent transcript reading and **Open in terminal**, and includes Antigravity in batch **Stop all sub-agents**.
- **Broken CLI shim fallback.** Skips broken `asdf`/`mise` shims automatically when a working binary exists elsewhere on `PATH`.

### Fixed
- **Computer Use stale stop-flag lock across turns.** Stopping Computer Use (`Stopped by user` or Esc kill switch) no longer permanently blocks subsequent user turns: sending a new human message in Poly atomically clears a stale `killed` lock while preserving manual Pause/Takeover states and keeping the `LOCAL_PEERPID` guard so agents can never un-kill themselves.
- **Computer Use Open/Save panel regression.** Powerbox Open/Save dialogs are no longer globally denied while retaining per-host deny-list enforcement and the global Secure Event Input guard.
- **File paths with whitespace, `.html/` trailing slashes, and remote PDF links.** Dropped, picked, and SSH-uploaded paths containing spaces or parentheses are backtick-quoted on insert (including in Compare), plain-text/quoted/percent-encoded links render as single clickable file links without splitting at spaces or swallowing surrounding prose, trailing slashes or subpaths after `.html`/`.htm` open as HTML files instead of broken directories across chat/files/terminals, and `Browser.swift` canonicalizes local and remote `.html/` URLs cleanly without directory redirect loops.

## [0.3.7] - 2026-12-14

### Added
- **Unlimited on-device dictation with macOS 26 SpeechAnalyzer, neural noise isolation, and right-click mic switching.** Dictation removes the 60-second and 18 MB limits, records 16 kHz mono WAV (~1.9 MB/min) to one overwritten temp cache file, transcribes directly on-device via Apple's macOS 26 `SpeechAnalyzer` (`SpeechTranscriber` + `DictationTranscriber`), applies Apple neural `AUSoundIsolation` across any microphone when **Reduce background noise** is enabled, preserves audio for 1-click **Retry** or clipboard recovery on chat switch, and lets you right-click the composer microphone button to switch input devices immediately.
- **Scrollable, pannable image viewer and Copy image.** Raster images, SVG previews, and conversation image tabs share one scrollable and click-and-drag pannable viewer with pointer-anchored pinch/`Ctrl`+wheel zoom, double-click Fit toggle, arrow-key panning, a **Fit** footer button, `⌃=`/`⌃-`/`⌃0` zoom on conversation images, and **Copy image** on Files image tabs.
- **HTML viewer quick actions and native remote SSH HTML preview.** Files and right-click menus offer direct 1-click view switching (**View as HTML**, **Edit source**, **Open as Preview/Live/Table**, bidirectional `⇧⌘V`) without burying Settings inside tab menus, and HTML files on remote SSH machines render natively inside isolated `poly-remote://` browser tabs.
- **Resuming stopped sub-agents.** Stopped Antigravity sub-agents keep their composer to resume directly (live or offline, stoppable via `session/cancel`), open-thread Codex sub-agents stay messageable after stopping, and closed-thread Codex sub-agents offer **Open as chat tab**.
- **Computer Use polish and Lightpanda preset.** `PolyCUA` adds macOS Open/Save dialog and sheet support, foreground HID fallback, `drag`/`wait`/`launchApp` actions, `windowId`/`query`/`rootRef` snapshot controls, on-demand live viewer frames, a persistent **CUA · Stopped** pill, and a one-click Lightpanda MCP preset.
- **Terminal continuity, Mac editing keys, and OSC 7501 waits.** Terminals now support Mac line/word shortcuts (`⌘A`, `⌘←/→/⌫`, `⌥←/→/⌫`), Option-click selection (`macOptionClickForcesSelection`), vendored Unicode 11 width handling, Finder file-drop shell quoting, multi-line paste confirmation, context-menu Find, `⌘`-click links with credential rejection and verified path checks, WebGL context-loss recovery (up to 3 retries), coalesced drag/window resize, parked live views across chat switches, last-working-directory restore, flood backlog protection (>4 MiB backlog resyncs via snapshot), and engine-parsed OSC 7501 wait states with foreground app logo fallback.
- **Interactive approval notifications, auto-dismiss timeouts, and independent terminal-wait alerts.** Approval and question notifications show concise ask text with deterministic IDs that replace repeats and auto-withdraw when cleared; non-blocking delivered notices auto-clear after 5 minutes; in-app error toasts auto-dismiss after 12 seconds (pausing on hover/focus); macOS approval notifications offer **Allow** (opening and focusing the approval card, never auto-approving) and background **Deny**; and waiting terminals alert independently when OSC 7501 reports `blocked` or `error`.
- **Agent-started worker chats (`start_chat`) and automatic parent callbacks.** When **Message other chats** is enabled for an agent, `poly-chats` provides `start_chat` (capped at 8 active workers per parent and nesting depth 2, always starting at CLI default approval inside the project boundary) with deduplicated completion and needs-you callbacks back to the parent chat.
- **Autonomous ACP turns and OpenCode/Kilo sub-agents.** ACP agents emitting unsolicited continuation updates open and settle synthetic turns cleanly (pausing during steering and handing off cleanly to user turns). OpenCode and Kilo sub-agents (`task`, `delegate_task`, `background_task`) appear in the Agents panel with live child-session updates, batch Stop, and **Open as chat tab**.
- **Task progress badges, unified attention ranking, and cross-machine chat messaging.** Active task lists surface a compact `done/total` progress pill on sidebar rows and `⌘K`; sidebar, `⌘K`, and the macOS menu bar share one `waiting → unread → running` attention ranking; `⌘K` adds a **This chat** scope; Markdown Question cards fold long details cleanly; native transcripts can be downloaded directly; and chats can message other chats across remote SSH machines.
- **Mac app updates, diagnostics, and guardrails.** Sparkle update errors and last-checked time surface in Settings › General (hidden on non-Sparkle builds); updating to a new version shows a quiet, dismissible **What's new** notice; **Help › Report a Problem…** previews the exact non-sensitive text before opening a pre-filled GitHub issue; and `poly://new?path=` asks for confirmation before adding unknown local folders.
- **Usage pace mark, live Codex hooks, and editor/Checks polish.** Plan usage bars show a subtle elapsed-time steady-pace mark; Codex hooks render live on `hook/started` and update in place on completion; file footers show non-LF line endings (`CRLF`/`CR`); merge confirmations in Checks name any failing or still-running checks; and Settings search focuses the matched control.

### Changed
- **Main-chat close protection and active-pane highlight.** The primary chat tab no longer closes accidentally from `×`, middle-click, or `⌘W` (pressing `⌘W` in the main chat pane closes an adjacent visible side chat or split tab instead, with explicit **Hide chat tab** in its menu when another visible tab is open), and split views accent-highlight the focused pane's tab bar.
- **Hardened Computer Use (`PolyCUA`).** `cua_act` globally refuses synthetic input whenever macOS Secure Event Input is active; the Escape kill switch ignores PolyCUA's own synthetic Escape events while reacting immediately to physical presses; and the deny-list expands to cover NordPass, `loginwindow`, Open/Save panels, Notification Center, and Privacy & Security panes.
- **Worktree clones, lock protection, and SSH sign-in backoff.** `.worktreeinclude` copies use APFS copy-on-write clones on macOS; removing a Git-locked worktree is refused with its lock reason; and SSH sign-in retries back off 2 → 5 → 10 minutes (retrying immediately on manual sign-in).
- **Theme contrast and network allowlist checks.** The Colors Contrast slider enforces a runtime 4.5:1 text contrast floor; all 88 themes' syntax tokens meet ≥4.5:1 against `--code-bg`; and `npm run check:network` enforces the engine's outbound network allowlist.
- **macOS runtime and CLI adapter hardening.** Raises `RLIMIT_NOFILE`, rotates `engine.log`, clamps restored window bounds to `visibleFrame`, flushes drafts cleanly on quit, paginates Codex `model/list`, caps ACP frames at 64 MiB, supports Cursor `ask_question` and ACP `session/close`, and diagnoses macOS TCC folder timeouts without stalling on wedged volumes.

### Fixed
- **USB and external microphone selection on macOS.** Removed `AUVoiceIO` voice processing during CoreAudio capture and switched to `kAudioOutputUnitProperty_CurrentDevice` readback + `inputFormat(forBus: 0)` so external USB mics (such as 16 kHz 2-channel webcams) capture cleanly instead of recording silence.
- **Page error resilience, Compare, and file-tab placeholders.** Uncaught page errors and promise rejections are deduplicated into one concise notice and logged to `engine.log` with query strings and tokens redacted; failed-turn diagnostic handoffs strip URL queries and tokens; file-tab placeholders center properly; and Compare cleanup detaches listeners cleanly.

## [0.3.6] - 2026-12-10

### Added
- **Codex "Yes, clear context and implement" on plan cards.** Codex's plan approval card now offers all three numbered choices — `1. Yes, implement this plan`, `2. Yes, clear context and implement` (starting a fresh Codex thread with the approved plan via `thread/prepareApprovedPlan` and no switch note), and `3. No, stay in Plan mode`.

### Fixed
- **Withdrawn messages never leak through `<full-record>`.** Edited-away turns, their metadata (`turnPatch`, `turnFiles`, agent titles, first-message preview), and queued follow-up snapshots are stripped from the readable chat record passed to agents.
- **Simultaneous engine startup lock race.** Two engines starting on the same data folder at the same millisecond no longer both fail on SQLite lock contention; one wins cleanly and the other gets a clean refusal.
- **Composer chat-switch flash and model menu first click.** Switching chats no longer flashes new-chat defaults for a frame (or sends with stale defaults during load), and opening the model menu as a new chat opens in another project no longer closes it on the first click.
- **Limit reset-time offset parsing and browser narrow split.** Bare numbers like `"-1 credits"` or `"-10 credits"` after a timestamp are no longer misread as timezone offsets; in the browser backup at `700–960 px`, two side-by-side chats now land in one consistent layout regardless of resize direction.

## [0.3.5] - 2026-12-10

### Added
- **MiniMax Dark**, under Dark theme in Settings › Appearance & Keys: a black palette on MiniMax's brand colours, its coral as the accent and the pink-red, purple and blue of its gradient stops, flat, as the syntax and terminal colours.
- **Chat font size**, under Appearance & Keys › Fonts: the conversation's text on its own (your messages, the replies, the notes among them and what you type), apart from the rest of the window. Until you set it, it is the UI font size's, as before.
- **18 more agents**: Kimi Code, Qwen Code, MiniMax Code, Qoder CLI, Qoder CLI CN, CodeBuddy Code, MiMo Code, Mistral Vibe, goose, Factory Droid, Auggie, Cline, Muse Code, Command Code, Poolside, OMP, GitLab Duo and Cortex Code, each run over the Agent Client Protocol as its own CLI runs it, with its own installer, sign-in, logo and colour in Settings › Agents and the model menu.
- **Right-click menus, Split default, and Reload Window.** Clicking Split opens a terminal by default (configurable in Settings › General › Split opens), while right-clicking Split opens the full split menu; toolbar menu buttons (`+`, `⋯`, `More tabs`, `Actions`, `Sort & Display`) open on right-click too; WebKit's context menu appears only in text fields, on pre-selected text, and on images (no stray "Look Up" on buttons or unselected text); terminals get a right-click menu whose Paste keeps focus in the terminal; `Reload Window` joins ⌘K and the Mac View menu, asking before discarding unsaved edits.
- **Claude `!` shell commands and Stop all sub-agents.** Leading `!` commands in Claude chats run directly in your shell (bash/zsh, falling back from fish) and feed their output to the next turn without hanging on background jobs; the Agents panel's Stop all sub-agents stops running Claude sub-agents via Claude Code's own `stopTask`.
- **OpenRouter model catalog for Codex.** Where OpenRouter is configured for Codex, Poly fetches OpenRouter's public model catalog as Codex does and lists it under Codex's model menu.

### Changed
- **Hermes Agent 1.0's own edit modes.** Manual, Accept edits/Auto and Full access pick Hermes 1.0's Default, Accept Edits and Don't Ask (its new `edit_approval_policy` option) as they did 0.19's modes.
- **The archived Kimi CLI is named.** Where `kimi` is the archived Kimi CLI (1.x) rather than Kimi Code, Settings › Agents says so and offers Kimi Code's installer.
- **DeepSeek Harness says it needs Node.js 24.9 or later** when it ends without answering, and in its Install window.
- **MiMo Code's local server.** Like an OpenCode too old for a password, MiMo Code lets any program on the computer read its stored provider keys while a chat runs, as no version of it yet takes a password; Settings › Agents says so once it has run.
- **Qoder CLI installed with npm signs in with `qodercli login`**, where its own sign-in named Node.js alone.
- **Every font size moves in half-pixel steps** (UI, Chat, Code and Terminal): 13.5 px and 15.5 px can be chosen.
- **Native CLI permission modes and plan approval cards.** Each agent's permission menu uses its own CLI's modes, labels, and ⇧Tab order (Claude: Manual, Accept edits, Plan, Bypass permissions, Auto; Codex: its own permission profiles honouring `config.toml` network access and writable folders), carrying the closest non-escalating mode across switches (including leaving OpenCode/Kilo Plan/Ask safely). Plan approval cards offer each CLI's own choices with number keys.
- **Native Stop, session grants, Codex Send now, and CLI titles.** Stop sends only the CLI's own interrupt without killing the process (offering **Force quit agent** only if a turn hasn't stopped after 10 s); idle shutdown preserves chats holding "for this session" permissions; Codex turn requests no longer time out after 20 s; Send now works in Codex chats (and Claude Code drains its own queued messages at turn end); titles and renames sync to Poly-created Claude and Codex sessions; `/memories` opens the picker in Codex side chats.
- **Claude code rewind uses Claude Code's own file checkpoints** and restores only files changed by the withdrawn turns, preserving hand edits, other chats' edits, and Redo backups (blocking while another chat runs in the same checkout, and tracking sub-agent file edits).

### Fixed
- **Idle engine memory (~13 MB lower).** Replaced Node's global `fetch()` in OpenCode/Kilo local server and SITREP calls with `node:http`/`node:https`, avoiding `undici`'s WebAssembly parser allocation (+16 MB RSS regression from 0.3.4).
- **Sidebar, top-row, History, and reload polish.** Esc on the sidebar selection bar returns keyboard focus; sidebar filtering reveals its first match and restores scroll on clear; the first chat reorder after launch glides; full-view top-row buttons no longer overlap; the browser backup's right panel stays open at narrow widths; History re-places sessions when a missing worktree folder returns and shows Size and Reveal Log for compressed Codex `.jsonl.zst` rollouts; reloading mid-probe no longer leaves WebKit "access control checks" page errors.
- **Claude bad-key failover and scheduled Full access.** When Claude Code hits a bad provider key, Poly stops retrying after 3 s and switches cleanly to the next configured key (respecting Stop mid-retry); scheduled runs keep Full access when configured.

## [0.3.4] - 2026-12-10

### Added
- **Antigravity's sign-in and Kilo's own.** Where agy is not signed in, the model menu shows agy's own words and Sign in… instead of an empty list; Kilo's Sign in runs `kilo auth login`.
- **ACP agents show their thinking, task list, sources, context and cost.** OpenCode's, Kilo's, Pi's and other ACP agents' thoughts show as thinking, OpenCode's and Kilo's task list as the turn's plan, their searches and fetched pages in Sources, and context use and cost as the agent reports them.
- **Agents can press buttons and set values directly.** Computer use's `cua_act` gains `press` (the control's own AXPress) and `setValue` (a field's value set at once), which work on a control behind another window with no pointer or keys; both stay behind the deny-list, the password-field refusal and Esc.
- **Playwright MCP (Headless) in Settings › General › Computer & Browser Use**, opt-in for each agent: `npx -y @playwright/mcp@latest --headless --isolated`, a headless Chrome with its own clean profile for each chat.

### Changed
- **OpenCode, Kilo and Pi work like Claude Code and Codex in the model menu.** Their models sit under their providers, plans and free models marked, a gateway's hundreds folded by maker until opened or searched, with search and Refresh in the menu; a model, effort or mode picked while the agent works reaches it at once, and Compare and scheduled tasks send the agent's picks too.
- **Manage models turns OpenCode's models on and off in OpenCode itself** (`"disabled": true` in its own configuration, comments and all else kept), every change of one Save in a single edit, so OpenCode's own list and Poly's menu never disagree.
- **Add a provider… for OpenCode, Kilo and Pi**, from Settings › Agents and the model menu; OpenCode 2.x's keys are saved and removed through its own server, never on a command line.
- **Full access for OpenCode and Kilo.** Once Full access is made available in Settings (asked once), every agent's permission menu offers it; OpenCode and Kilo get it through their own permission settings, and it is off while their own Plan mode (and Kilo's Ask) is picked, the menu saying so.
- **The limit bar is one line naming only the agent that stopped, with one way on.** The same agent's other plan comes first, then its free models, then providers paid by the token, each on the model you last used there; Always switch automatically follows the same order. A plan spent since your last completed turn is never offered again, by any agent.
- **Plans read as plans.** Plan usage never says "Not reported", and a session on a plan shows the plan's name, never a dollar estimate. Each provider plan has one name across agents (Z.AI Coding Plan, MiniMax M Plan, Kimi For Coding), apart from its pay-as-you-go.
- **Refresh updates every chat and Settings.** One Refresh reads every agent's providers, models and plan usage again, and every open chat's model menu and Settings redraw when an agent's lists change: a Refresh, a key added or removed, a model turned on or off, its configuration file edited.
- **History works with OpenCode, Kilo and Pi sessions as with Claude's and Codex's.** Delete removes a session through the agent's own `session/delete` where it offers one, Copy resume command gives the agent's own line (`opencode --session`, `kilo --session`, `pi --session`), and a side chat forks the session where the agent can.
- **The sidebar stays light with many projects.** A change to one chat redraws only its project's group, not the whole list; coming back to the window sends nothing when the list has not changed; counts and the status bar redraw at most once a frame. With 50 projects open, coming back to the window no longer reads and redraws 290 KB of chats.
- **History is fast at any size, on this Mac and on other machines.** Each machine keeps an index of its CLI sessions and of Poly's chat logs (`cache/history.db`), brought up to date by checking which files changed, so History shows its first rows within about a second the first time even with tens of thousands of sessions, and at once after that, lists a page at a time, and while it stays open sends only what changed. ⌘K's search of messages reads that index instead of every chat log on each key, and runs one search at a time while you type. Opening a very large session in a tab takes seconds instead of minutes, and its preview reads only its end.
- **Switch worktree works for chats on another machine, and an agent can move its own chat.** The chat's menu, the message box's Local/Worktree chip, a side chat's chip and a drop on a worktree now move a chat of a project on another machine too, and Choose folder… browses that machine. With Message other chats on, an agent can move its own chat to another folder or worktree of its project (`move_chat`), as the Codex app lets an agent hand a chat off; the move is made when its turn ends, and the chat says so.
- **Paste a key for OpenCode, Kilo or Pi.** Settings › Agents › Provider keys › Add key… opens one window: a provider (OpenRouter first, the providers Poly knows for that agent, or any provider id typed) and the key, masked. Save gives it to the agent through its own login, so it lands in the agent's own key store, and the list of providers the agent holds keys for, and its models, are read again; Remove uses the agent's own logout.
- **Several keys per provider for OpenCode, Kilo and Pi.** Each key added is kept in Poly's list of that provider's keys (OpenRouter's is the same list as Claude Code's and Codex's); when a turn is refused for its key or the key runs out, the next key goes in and the turn continues, as it already did for Claude Code and Codex.
- **Settings › Providers.** Every provider you keep keys for or an agent is signed in to, how many keys and which agents use them, with Add to Claude Code, Codex, OpenCode, Kilo or Pi; Settings search finds it ("openrouter").
- **Grok Build is an offered agent** (xAI, `grok agent stdio`): Install and Set up… (`grok login`) in Settings › Agents.
- **Computer use costs agents far fewer tokens.** A snapshot is one line per control, with no positions unless asked (`boxes`) and no second copy as JSON; a control keeps its `@eN` across snapshots while it stays, even when it scrolls, and a repeat snapshot says how many controls are new, changed or gone.
- **Computer use's server for each agent is PolyCUA itself** (`PolyCUA --mcp`), about 11 MiB where Node's bridge took about 80 MiB, so agents left open no longer hold hundreds of MiB between them. An agent already set up keeps Node's bridge, which still works, until you next turn computer use on for it.
- **Settings › Appearance › Mark agents by: Logo or Color.** Logo stays the default; Color shows each agent as a square of its own colour, no two agents alike and none like the grey of an agent you added yourself, in the sidebar, tabs, menus and everywhere else an agent's mark shows.
- **One name for a chat with no project: General.** File › New General Chat (⌥⌘O) and ⌘K's New General Chat, as the sidebar's General; they were "New Standalone Chat" and "New Chat Without a Project".
- **Selecting chats moves nothing in the sidebar.** While chats are selected (⌘- or ⇧-click), their bar (Tag, ⋯, Clear) takes the sort row's place above the filter field; before, it came in at the top of the list and pushed every row down, so a second ⌘-click landed on the row above the one aimed at. Esc on a selected row or the bar clears the selection.
- **Section headings in the sidebar are as large as the rows under them.** "Pinned" and "This chat" were a size smaller than the chats they head.
- **Live draws lists as lists.** In a Markdown file's Live view, `-` items show as bullets (nested ones indented), numbered items keep their numbers in line, and `- [ ]` / `- [x]` show as boxes you click to tick or untick, the done ones struck through, as Obsidian's Live Preview draws them (drawing copied from the MIT-licensed atomic-editor). Headings, emphasis, links and code still show their marks only where the caret is.
- **A Markdown file's Preview is the finished page.** Preview now draws the whole file as a page you read, as VS Code's Markdown preview does: bullets, numbered lists, checkboxes, tables, code, quotes, diagrams and math, with working links, at a reply's size and its headings at a document's (GitHub's: `#` twice the text and ruled under, `##` one and a half times). The editor that draws the Markdown as you type is still there as **Live**, beside Split and Source. ⇧⌘V goes from Preview back to the view you edit in (Source unless you chose Live or Split) and back again, keeping your place; a double-click on the page edits it there; ⌘F finds in the page. A file you had set to open in Preview opens as the finished page; Settings › General › File viewers by type offers Live preview for `.md` too.
- **Dictation shows it hears you and has its settings.** While you dictate, a level meter beside the stop button moves with your voice. Settings › General › Dictation shows the microphone in use and picks another in place, adds Reduce background noise (macOS's own voice processing, on by default; Control Center's Mic Mode can then switch it to Voice Isolation) and Language (the languages the Mac recognizes on-device), and dictated text now comes punctuated.
- **An approval's "don't ask again" choices are a tidy list, not big grey buttons.** Each one the agent offers sits on its own quiet row above Deny and Allow once, in the agent's own words, with the commands or folders it covers shown as code. Claude's is one row worded as Claude Code words it ("Yes, and don't ask again for `npm run test` and `git status` commands in `~/proj`"), granting at once all that Claude Code suggested, as its own prompt does; a skill keeps its two. An ACP agent's "Always reject" is offered too, while Deny and Esc stay its one-time refusal. Number keys pick them as Claude Code and Codex number their own prompts: 1 allows once, 2 and on pick the rows, the last denies, shown beside ⏎ and Esc; a request the agent marks as needing care takes no number keys and never approves on Return.

### Fixed
- **An edited message's old words are gone for every agent.** The record a switch note points an agent to is now a copy of the chat's log without the turns you withdrew by an edit or a rewind, kept so at each rewind, as Claude Code's own rewind leaves nothing of them in its session; before, an agent reading the record could repeat a word you had edited away.
- **A side chat's first message gives its agent what the main chat's session never held.** Where the main chat's last turn was another agent's, was stopped, or was an edit stopped before any reply, the side chat's fork of the session is now told those turns, as the main chat's own next turn would be; before, it went on as if they had not happened.
- **Two Poly engines starting at once on one data folder no longer both refuse it.** Taking the folder's lock waits up to a second, as SQLite's busy timeout does, so one opens and the other says it is in use (before, both said so in 5 of 20 tries).
- **Granting Screen Recording takes effect at once.** After you turn Poly on in Screen Recording, computer use sees it within seconds and its permission card goes, with no quit of Poly or its helper.
- **Computer use never sends a shortcut that quits an app, logs out, locks the screen, opens Force Quit or empties the Trash** (⌘Q, ⇧⌘Q, ⌃⌘Q, ⌥⌘Esc, ⇧⌘⌫, with any extra modifier); the agent is told why.
- **Codex's computer use under another data folder reaches that folder's helper**, not the Mac's own.
- **Every button in the window's top row shows its tooltip at once**, as the pane's own buttons do: the sidebar toggle, New chat, Back, Forward, Run, Compare, the terminal and the right panel. In the Mac app their tooltips came late or not at all.
- **Numbers and comments in code blocks are easier to read in the light theme** (4.7:1 and 5:1 against the code's background, from 4.0:1 and just under 4.5:1).
- **An approval takes the keyboard when it arrives**, unless you are writing a message, so Return and the number keys answer it (Esc already did); a Return or number key in its first 150 ms answers nothing, so a key already on its way as it appears is not taken for an answer, while Esc denies at once, and so does Return on a card that opens on Deny (its Deny has the focus); before, an empty message box kept the focus and the card's buttons were reached only with the mouse or many Tab presses.
- **The chats you are looking at in the sidebar stay put when chats above them change.** Archiving, unarchiving or deleting a chat above them, pinning or unpinning a chat below them (Pinned grows or shrinks above), a new chat coming in above them, or a project or Pinned above them folding no longer moves the rows in view; before, each moved them by a row or more, and by the whole folded group for a fold. When a chat in view moves up out of it, as one you pin or one that starts working and goes to its project's top, most rows in view stay and the fewest move to close its place. Scrolled to the top, what comes in above still shows.

## [0.3.3] - 2026-12-09

### Changed
- **Every ACP agent's model, effort and mode before the first message.** OpenCode, Pi, Kilo, Kiro, Cursor and the rest show their own models, each model's own effort levels and their modes in the message box (the mode in the permissions control's place, ⇧Tab cycling it; Pi's ⇧Tab cycles its thinking level, as Pi's own does), in side chats and in Settings › Agents (Default model & effort, Default mode); a pick the agent no longer offers says so.
- **Switching back to an agent picks up its own session.** Claude and Codex go on in the session they already had in the chat, however long ago and on whatever model or effort, told only what happened while they were away; a new session starts only when there is none, the agent's own CLI says it is gone, or its provider changed.
- **Adding a project is one menu, on any machine.** The sidebar's + lists Open Folder…, New Project… and Clone Repository… for this Mac and for each connected machine, then Import Projects…. New Project… makes the folder and runs `git init` in it, on this Mac (the system's save panel) or another machine; other machines' folders open in a browser with one path-and-filter field, arrows, Enter, Tab and Backspace. File › Add Project… is now Open Folder… (⌘O), beside New Project…; the Machine dropdowns are gone.
- **A project's menu says Import session…** and opens History on that project's CLI sessions not yet in Poly.
- **The sidebar's filter field is always shown**, above the chat list: ⌥⌘F puts the caret in it, Return opens the first chat left, ↓ moves into the list. The funnel beside it still holds State, Agent, Tags and Scope.
- **Live CUA opens beside the chat whose agent is using the computer**, never over the chat you are looking at and without taking focus; while that chat is off screen nothing pops up, and the status bar's CUA names the chat and takes you there. A computer-use step has a Live view button.

### Fixed
- **⌃= / ⌃- / ⌃0 zoom the document beside the chat while you type in the chat.** With the caret in the message box, the keys zoom the document on screen (the one you last used when several show), as ⇧⌘V already reaches it. ⌘+ still zooms the whole window.
- **Every document shows its zoom.** A small − 100% + sits at the end of each document's footer (text, Markdown, images, SVG, PDF) and the folder browser's; click the level to go back to 100%. Its tooltips name ⌃-, ⌃0 and ⌃=.
- **A message sent right after switching chats goes with that chat's own settings.** A quick Return before the chat had finished loading went with the new-chat defaults (agent, model, effort, Read only and permissions, here Bypass permissions) instead of the chat's own, and a quick ⇧Tab saved them over the chat's; now the message waits the moment it takes to read them, and the box's controls stay blank meanwhile instead of showing the defaults.
- **Switching chats no longer flashes the New-chat screen.** A chat with messages no longer shows "What should we build in…" with the message box in the middle for a moment while it loads.
- **Copying across messages copies only what was said.** A selection over several messages no longer picks up times, the agent's name, "Worked for…" or a code block's language label; the words and the code copy as before.
- **Typing always goes where you are looking.** Settings takes the keys when it opens (the setting it opened at, else its search), and nothing typed there can reach the chat behind it or be sent. After a menu, a dialog, History or Settings closes, the caret goes back where it was, usually the message box, instead of the sidebar's filter or nowhere. Poly starts with the caret in the chat's message box, and puts it back there when the window comes forward with nothing focused. Closing the chat's tab no longer leaves keys typing into a hidden box. ⇧⌘⌫ Delete Chat…, ⌃` Terminal and ⌘⏎ Send in Background now work from the message box. Tab no longer stops on the resize dividers. ⌘K "New Chat" starts a chat instead of opening a setting. The Undo notice after archiving goes away after 8 seconds (kept while the pointer is on it).
- **Cancelling Open Folder… or New Project… while a folder loads adds nothing,** and asks nothing more; a chat a dialog opens (Open Folder…, Clone, Import Projects, a pull request) takes the keys when the dialog closes; the folder browser's button no longer stays stuck when the path is edited to a relative one while it waits.
- **Opening a chat puts the caret in its message box.** A click (or Return) on a chat, Pinned or side chat row, a worktree, a folded project's name, and every New chat (the sidebar's, a project's +, its menu, ⌘N, ⌥⌘O, ⌘K) leave typing in the chat, no longer opening the sidebar's filter. Typing filters the sidebar only on a row reached with the keyboard.
- **A quick Stop and a new message no longer throw away a Claude session.** Where Claude's session had begun in another working tree's folder, Poly could not find Claude's own record of it and began a new session with a warning; it now finds the record wherever Claude keeps it, and if a record ever cannot be read the session still goes on, given every turn since its last one that ended cleanly (after a quick Stop, normally just the stopped turn).
- **Editing a Claude message you stopped keeps Claude's session.** As in Claude Code's own rewind, the conversation goes back to before that message and Claude goes on in the same session; it no longer starts a new one when the stopped turn had no reply yet.
- **Stopping or quitting while Claude answers an edited message keeps Claude's session.** Your next message goes on in the same session: from Claude's partial reply where it had begun one, else from before the edited message, which Claude is then given again. It no longer starts a new session given the whole conversation.
- **History no longer gives a Claude session a look-alike folder.** Claude files `foo_bar`, `foo-bar` and `foo.bar` together; a session there whose own folder cannot be read now shows Folder unknown instead of taking another session's folder, so Resume and Import no longer start it in the wrong project.
- **Forking a Claude chat whose session began in another working tree now works,** instead of failing with "Session … not found".
- **A click on the model menu, effort, chips, Send/Stop or the usage ring is no longer lost** when the message box redraws under it, as it does in the first moments of a new chat.
- **Computer use no longer asks macOS for permissions each time Poly starts.** macOS asks only when you turn computer use on or click Open Settings, and only for what is missing. Poly's cards now name the entry to turn on: PolyCUA under Accessibility, Poly under Screen Recording (macOS lists Poly's helper there as Poly); and they show nothing while the permissions are unknown.
- **Another machine no longer stays "in use" after Poly updates or quits.** Poly's engine there ends when your Mac goes, and a new one ends an earlier one whose Mac is gone and takes its place, letting it finish its own shutdown even when two connect at once; while Poly on another computer is connected, even while it is busy, its engine is never ended, and Poly connects by itself once it lets go.
- **Quitting Poly while Claude runs a background sub-agent** now ends that turn with Resume, as any other cut turn does, instead of marking it finished.

## [0.3.2] - 2026-12-09

### Added
- **Menu bar icon.** Poly's `P` in the menu bar shows what needs you and what is running; its menu jumps to any of those chats, recent chats, New Chat, Search, Usage, Settings and Check for Updates, and stops Computer Use. Launch at login and hiding the Dock icon while the window is closed are in Settings.
- **Split on every pane.** The Split button shows on every pane, and splitting a one-tab pane offers a new chat, side chat, terminal, browser tab or file in the new pane.
- **Side-by-side Compare.** Send one prompt to two or three agents or models at once, each in its own worktree or the shared folder, and keep the one you like.
- **More agents and Git.** DeepSeek's `dsh` as an agent; History, resume and fork for ACP agents; `/compact` for Kilo; Clone repository; Start chat on a pull request; Update worktree from base.
- **Folders you can open.** Folder paths in replies are links: a folder in the project opens in Files, any other in a Folder tab with breadcrumbs, filter, list or thumbnail grid.
- **Viewers by file type.** Choose per type whether HTML, Markdown, SVG and CSV open as text, preview or in a browser; switch views from the file's header or with `⇧⌘V`.
- **Zoom one document.** `⌃=`, `⌃-` and `⌃0` zoom the open file, image, PDF, folder or browser tab without zooming the app.
- **Side chats.** Switch a side chat's worktree, move a side chat to a main chat, and see a running or waiting side chat on its parent's row.
- **Restart to Update** once an update is downloaded, and **Help › Copy Diagnostics** for bug reports.

### Changed
- **Switching agents is quiet.** No line over the message box when you pick another agent; the Brief tab still shows what it will be given.
- **The sidebar stays where you left it.** Stopping, finishing, archiving or closing a chat no longer scrolls or unfolds the sidebar, and archiving the open chat moves to the chat next to it.
- **Smoother drag and drop** in the sidebar, with edge auto-scroll and no snap-back.
- **Sources under This chat** show each file's name first.
- **Long chats stay fast:** only recent turns are drawn until you scroll up, and a running turn is updated in place.

### Fixed
- **OpenCode and Kilo's local server now needs a password**, so other programs on your Mac can no longer read your stored provider keys through it.
- **One OpenRouter key list** for both CLIs, and a provider's refusal is judged by its own words.
- **A spent Antigravity pool** no longer marks the other pool's models "Usage limit reached".
- **A pinned chat dropped on its own worktree** no longer moves its folder.

## [0.3.1] - 2026-12-08

### Added
- **Compact and Tall Pinned row styles.** Switch Pinned chats between **Compact** (single line with subtle rounded-square tag swatches) and **Tall** (two lines with full-width titles on line 1 and project, machine, tag chips, worktree, and sub-agents on line 2) from Pinned's `⋯` menu or **Settings › Appearance & Keys › Sidebar**.
- **Draggable project folders in Grouped Pinned.** When Pinned is grouped by project, drag project headings (or press `Space` and arrow keys) to arrange pinned folders in their own independent order without changing your main project list order.
- **Optional visibility toggles for Pinned and Tags.** Toggle **Show project**, **Show tags**, and **Show time** directly in Pinned's `⋯` menu, plus **Show tag bar** and **Show tags on rows** in **Sort & Display** and Settings.
- **Project folder emojis.** Set any emoji (including flags, keycaps, and multi-person emoji) for a project in **Edit project…**, with quick picks and clean hover-to-chevron transitions across the sidebar, Pinned, and Command Menu (`⌘K`).
- **Stay-open Filter popover and honest Active Filter strip.** Click the filter icon in the sidebar header to search by name and combine **State** (`Needs you`, `Running`, `Unread`), **Agent**, **Tags**, and opt-in **General chats only** in one pass without the popover closing after each click. Every active filter shows as a dismissible pill with a one-click **Clear all** button.
- **Upgraded Tags across the app.** Eight-color rounded-square tag swatches (keeping circles for live status indicators), single-row Tag strip with `+N` overflow and `Any`/`All` multi-tag matching, keep-open **Tag** chat menus, bulk multi-select **Tag N selected**, a **Tags** row in **This chat**, tag search in `⌘K` and History, and automatic tag sync to connected SSH hosts.
- **Settings › Appearance & Keys › Sidebar.** All persistent sidebar, Pinned, and tag display preferences now live-sync with inline menus and are searchable via `⌘K`.

### Changed
- **Pinned always lives at the top and hides automatically when empty.** Removed the confusing "Inside projects only" placement option (existing preferences migrate automatically back to the top section).
- **Renamed the sidebar's flat chronological view from "List" to "Recents".**
- **Streamlined sidebar header and filter menus.** Removed the duplicate sidebar search icon, the inverted "Chats from projects" toggle, and redundant Pinned submenus from **Sort & Display**, while keeping one-click **Import projects…** and **Add project**.

### Fixed
- **Tagging chats on remote SSH hosts now persists cleanly** by syncing tag definitions to connected remote engines.
- **Active filters now uniformly expand folded Pinned, project, and remote machine groups** and offer a one-click **Clear filters** button in empty filtered states.
- **Deleting an actively filtered tag** now prunes it from active filters instead of leaving an empty list, and adding a tag in **Manage tags…** no longer saves a placeholder before you confirm.
- **Dragging pinned chats or folders from Most recent** now preserves hidden/filtered pins and restores your prior manual order on Undo.
- **Closing the sidebar (`⌘B`) or opening History** cleanly dismisses an open Filter popover.
- **Live updates to folded Pinned badges and `"This chat"` tags** now refresh immediately, and `General` is no longer falsely draggable in the project list.

## [0.3.0] - 2026-12-07

### Added
- **Self-contained, signed, notarized Mac app with in-app automatic updates.** Poly now carries its own Node.js and engine inside `Poly.app` (no separate Node install or source checkout needed) and updates itself with Sparkle 2: **Poly › Check for Updates…**, background checks with install on Quit, and **Update automatically** in Settings › General.
- **Several keys for one provider.** A provider's dialog (Settings › Agents) takes more than one key: "Add key", a name for each, drag or Move up and down for their order, and "Use now". A key you type is the one in use; the one before it stays in the list. Poly keeps the list in its data folder (`provider-keys.json`, readable by your account alone); the CLI's own setting still holds the key in use, and with one key nothing is kept and nothing changes.
- **When a key runs out or is refused, the provider's next key takes the turn on**, with one line in the chat ("Z.ai: Key 1 ran out. Continued on Key 2."). Only among one provider's keys: which agent or provider takes over at a limit is as before. A key that changes this way never ends a command or sub-agent a chat has running; that chat takes the new key when its work ends. It moves when the agent reports the refusal or the limit: Z.ai answers Codex's bad key with no error Codex can read, so there nothing moves, and Use now picks another key.
- **Where "Get a key" is Poly's referral link, the dialog says so** under it, with what the link gives you. Z.ai's is the first: 10% off a first GLM Coding Plan subscription. Z.ai is listed first among providers, and where a chat stops at a limit with Codex installed, the row offers "Set up Z.ai for Codex…". Your own Z.ai key works as before.
- **Providers on a connected machine** have the same key lists, kept on that machine.
- **Show time** in Pinned's ⋯ menu (on by default; off hides ages on pinned rows while keeping states such as Limited).

### Changed
- **Pinned reads as its own section again**: a quiet "Pinned" section heading, a full-width divider below it, and a flat list by default showing each chat's project name on its row ("Group by project" stays available in Pinned's ⋯ menu).
- **Files and side chats join an existing split** instead of opening an unasked third pane (your own drags and Split commands still make new panes).
- **Remote machine names align at the right edge** of project folder rows, matching Pinned headings.
- **System sounds are used directly from macOS** on first use instead of bundling Apple's sound files inside the app.
- **Licensed under Apache-2.0.**

### Fixed
- **A chat holds the exact line you were reading** across pane moves, width resizes, and sidebar/panel toggles; a file editor keeps its line across hidden moves, Word wrap toggles, and disk reloads when an agent edits it.
- **Opening a file at a specific line** (from reply links, Search hits, ⌘P `:line`, or Git blame) when its tab is behind another tab now lands on that line instead of the previous scroll position.
- **Reduced background UI CPU and typing lag**: hidden chat tabs, hidden side-chat tabs, and hidden continued sub-agent tabs stop redrawing or re-reading while out of sight and catch up immediately when shown (keeping companion views, spinners, and unread marks live), and keystroke handling checks top-level dialogs without scanning the whole page.
- **Kimi's "Coding Plan, China" links its own key page**, and its keys are apart from the overseas plan's.
- **A provider defined only in a system-wide Codex configuration is no longer passed over** when Codex takes over at a limit.

## [0.2.13] - 2026-12-06

### Added
- **More providers by name.** OpenRouter, Vercel AI Gateway and Cloudflare AI Gateway for Codex; OpenRouter, Vercel AI Gateway, OpenCode Go and Kimi Code for Claude Code. Each is set up as its own page says, with your key the one thing asked.
- **A provider for the other agents.** OpenCode, Pi, Hermes, Kilo and Autohand get "Provider · Set up…" in Settings › Agents, which runs the agent's own sign-in command in a terminal tab. Poly holds no key of theirs.
- **Providers on a connected machine.** The same rows and dialogs for another machine's Claude Code and Codex, written on that machine; each dialog and confirm names the machine.
- **A new chat with no agent installed** shows the agents to install, in one step, and sends nothing until one is.
- **"Add a provider…" at the foot of the model menu.**
- After you save a provider for Claude Code, Poly offers to add it to Codex too, with the key you just typed.

### Changed
- **The task list, a turn's changed files and the bars over the message box** (queued messages, editing, Full access, a missing folder) are a soft filled surface, matching the hover cards, in place of an outline around them. A changed file shows its folder dimmed and its name in full, with its +/− counts at the row's end.

### Fixed
- **Dragging a tab no longer moves the window, and tabs drag across splits.** The window is now a plain macOS window, as Tauri and Electron apps use, so macOS no longer takes a press in the title-bar strip, where the tabs sit, as a window drag. The window moves only from empty space along its top. Any tab can be dragged to any pane's tab row, middle or edge, and a mark shows where it will land before you let go.
- **Every way of placing a tab follows one rule**: a drag, Split, the keys, opening a chat beside another, side chats and new tabs. A tab already open moves where it is dropped rather than staying put, an emptied pane closes, and a moved tab keeps its scroll: a chat following a running turn stays at its end, and one you were reading keeps its message in view.
- **A drop that would change nothing shows no mark**, such as a chat's sidebar row dropped on the edge of the pane where it already sits alone.
- **A provider you removed is no longer offered** when another agent takes over at a limit; Codex continues on its own default.
- **A model ID typed on a provider stays on that provider**, whatever characters it holds.

## [0.2.12] - 2026-12-06

### Fixed
- **A message you send while Antigravity is writing a reply no longer cuts the reply in two.** A table, code block or list in it stays whole and renders. Your message shows right after the reply, which is when Antigravity reads it, and its answer to you follows as a reply of its own.
- **A chat whose newest records draw nothing no longer opens empty.** That happened after many permission-mode changes (each ⇧Tab writes one) or with one long turn at the end. The chat now reads back until its messages show. A failed read says so, with Retry.
- **Remote Control turned on where Claude has no session that has seen the chat** (after another agent's turns, for example) **gives Claude the conversation first.** The process Remote Control starts is given the switch's note before it goes on, so a message from your phone reaches a Claude that knows the chat. Your next message from Poly then carries only what is new since. The Brief tab shows exactly what the next send will carry, and every note a turn carried.

### Changed
- **Remote Control can't be turned on while a new worktree's setup script runs**; it says so at once, in place of waiting.

## [0.2.11] - 2026-12-05

### Changed
- **Pinned is grouped by project**, one line a chat, each project named once (a remote one with its machine), its label's ⋯ and right-click the project's own menu. "Group by project" is a checkbox, on by default; off gives the single list back. **Details** (off by default) adds a line under each pinned chat: its branch, tags, pull request, working sub-agents and next run. The project and session lists are unchanged.
- **The "This chat" card is labelled lines**: Changes, Folder, Agents, MCP and Sources, chosen from its ⋯ or a right-click on its heading, with Reset to Default. MCP is one line: up to three servers by name, else a count per state in Claude Code's own words, failures in red, never a bare number, "+N" for the rest, and one Reconnect while a single server has failed and the agent runs.
- **The status bar shows the workspace on the left** (This Mac, Git, "N needs you · M working", ports, terminals, computer use) **and the chat on the right** (its background work by kind, model · effort · mode, context left, usage with its window, Settings). "N needs you · M working" opens a filter of exactly those chats. Narrow windows shorten items before cutting any. A saved Minimal bar stays Minimal.
- **Split panes resize proportionally:** opening or closing the sidebar or the right panel, or resizing the window, no longer takes it all from one pane. Dragging a divider sets the proportion; saved layouts open at the sizes they had.
- **The message rail's hover is a card**: your message (2 lines), the agent's reply (3), then what the turn made ("part-01.ts, part-02.ts, +13", images as a count), as plain words, in place of the system tooltip's list of every path.

### Fixed
- **Remote Control turned on while a chat's last Claude process was still ending no longer starts a second process on the same session**; it waits for that process (up to 15 s) and turns on in the turn's own process. Switching back to Claude and turning it on keeps it on through your first message, and a cold cache no longer sends Claude its conversation twice. Remote Control also survives an Edit or a cancelled send, keeps a sub-agent's type, and in a sub-agent's tab forks its transcript as the first turn would.
- **A Claude turn no longer hangs** after Remote Control started Claude beside another agent's idle process.
- **Ports no longer list the agent CLI's own port**, nor every port on the Mac for a chat in the home folder; a dev server an agent starts still shows.
- **Tooltips have their shadow** again.

## [0.2.10] - 2026-12-05

### Fixed
- **Turning on Message other chats reaches chats that are already open.** An agent got the chat tools only when its process started, so after you switched it on, a chat whose agent was already running still had none until Poly restarted. Now that chat's next turn starts its agent afresh on the same session, with the tools; an agent running background work, scheduled tasks or Remote Control keeps going and picks the change up once that work ends.

## [0.2.9] - 2026-12-05

### Added
- **A browser tab in Poly** (the Mac app). An HTML file opens in it as Safari opens one, its scripts reading its own folder and nothing outside it; a web page too, with Back, Forward, Reload, the address, find in page and Open in default browser. A page opens a new window only from your click and another app's link only once you allow it; one that keeps raising dialogs or starting downloads is offered a stop. From a file's footer or menu: Open in browser tab.
- **A chat follows Claude Code into a worktree it moves to.** Where Claude Code enters another worktree of the chat's repository (its EnterWorktree, or a turn that starts in one) or leaves it, the chat's checkout, Files, Changes, terminals and next turns follow, and so does a side chat that has not gone elsewhere. Poly never removes or hands off that worktree: it is Claude Code's. Moving the chat yourself stops the following.

### Changed
- **Computer use runs in a small helper app of its own, PolyCUA,** started only while computer use is on and quit when you turn it off or Poly quits; Poly itself listens on nothing. macOS asks for Accessibility and Screen Recording when you turn computer use on (from its switch or from MCP servers), or when Poly starts with it on, never in the middle of a task. A helper that cannot start is said under the switch.

## [0.2.8] - 2026-12-05

### Added
- **Terminal tabs show what runs in them**: the program's own title, and whether it is working, done, waiting on you or failed, where the program says so.
- **File tabs of the same name show their folder** to tell them apart.
- **File viewers by type** in Settings › General: open a kind of file in Poly, in its preview, or in an app of your choice.
- **Save As (⇧⌘S)** for any file tab, and a syntax mode picker in the editor's footer.

### Changed
- **A new chat starts in Local.** It runs in a new worktree only when you pick Worktree for it.
- **A turn's "N files changed" folds** under its chevron, open to start.
- **Return sends inside a code block and a list too.** ⇧Return makes the block, its next line or the list's next item; Tab and ⌘Return do what they do outside a block.
- **The sidebar shows the worktree line only on chats in a worktree**, unless you choose otherwise.
- **Hide pane is gone**; Maximize stays in a pane's ⋯. A pane 0.2.7 hid shows again.
- **Codex's plugin list opens at once** from the last one read, and is read again behind it.
- **A side chat's tab no longer offers Pin to sidebar**; Pin chat stays.

### Fixed
- **A message you add while Antigravity works no longer stays "Waiting" after Antigravity has it.** Antigravity takes such a message at once, but Poly showed it as taken only once no command was running, and Antigravity keeps a background command running until it exits: a message could read "Waiting" for over an hour while Antigravity answered it, and a Stop put it back in the box, so sending it again gave it to Antigravity twice. It is now shown as taken as soon as Antigravity accepts it, above the answer to it.
- **Theme cards and 23 of the restored themes' accents are readable**: each now meets 4.5:1 contrast.

## [0.2.7] - 2026-12-05

### Added
- **Chats can message each other, where you switch it on.** Settings › Agents › Message other chats, per CLI, off by default. A chat's agent can list your other chats, read one, and send one a message; it arrives as "From ‹chat› (‹agent›)" and waits for that chat's running turn to end, and one from a chat with less access waits for your Send. Each message is a file in Poly's data folder: no port, no server. Loops are cut at 28 messages in a chain and 50 between two chats.
- **Send now on a waiting message (Claude).** A message you add while Claude works shows as "Waiting"; Send now cuts the running step and Claude takes the message next, by Claude Code's own send-now request. On an Antigravity turn, a queued message's Send now stops the turn and sends it first. Antigravity's waiting messages and Codex have no Send now yet: Antigravity keeps a message through a stop, so sending it again would deliver it twice.
- **New File (⌥⌘N).** An untitled document in a tab, saved with the Mac's Save panel, and kept when you quit until you save or close it.
- **Tabs move by dragging**, between panes and to a pane's edge to split it. Each pane has its own row: Split, Restore and ⋯ (Maximize and the tab list).
- **Side chats open where you choose** (Settings' Open side chats, or where the last one went), and from a pane's +. In the sidebar, side chats can show as rows under their chat, with Pin, Tag and Mark as unread.
- **All 78 additional themes from before 0.2.0 are back**, each held to the same contrast as the rest.

### Changed
- **Subtler default borders and dividers.** Turn on **Increase contrast** for stronger lines.
- **Text at the Codex app's sizes**: 12 px only for ages, times, counts and badges; 13 px for other secondary text.
- **Explanations in tooltips** in Settings and the project and chat dialogs, not lines under each choice.
- **An agent's task list shows once**: over the box while it runs, then in its turn's fold.
- **A shut turn keeps every finished step inside its fold**, in order; a sub-agent's steps nest under it.
- **The message rail shows only where it has room** beside the text.

### Fixed
- **A side chat shows a message you add while it works as "Waiting"**, as the main chat does. It showed nothing until the agent took it.
- **Copy is back in a side chat's right-click menu**, first, and in the main chat's.
- **Side chats come back at their end, or where you left them.** A side chat whose last reply finished drawing after it opened stopped about 600 px short.
- **Antigravity no longer reports a sub-agent ended that ended long ago.** Antigravity's files still call a sub-agent "alive" after its process is killed, so every new Antigravity process took it as running, and Poly said "With it ended: 1 sub-agent it had running" each time it started another; one sub-agent of two days before was told ended three times. A sub-agent runs in the process that started it, so one from before a new process is now always past.
- **Notices follow the status bar** as it shows, hides or changes height.
- **Sidebar rows keep one height**, a pinned side chat shows once, General's folder is back, and Import projects… is one click in the list's head again.
- **This chat**, the card under the lists, is back, and /mcp opens its Sources again.

## [0.2.6] - 2026-12-05

### Fixed
- **The "Thinking…" / "Working…" line stays in view while a turn runs.** It is drawn where the turn begins; in a long turn, with your messages added to it while the agent works, it previously scrolled far above what you were reading, making it seem gone. It now stays pinned at the top of the chat's pane, and of a side chat's, over the turn's steps and over a long reply as it is written; shutting it keeps it where it was, and nothing jumps when the turn ends.
- **The blinking block shows only while words arrive.** It also blinked while an agent thought or waited on a command after writing, like a waiting terminal.
- **A side chat moved to another agent is given the main chat's conversation.** A side chat that began on the chat's own agent gave the other agent only its own messages; it now gives the main chat's conversation up to where the side chat branched off, read from the main chat's record, not copied. A side chat whose main chat can no longer be found says so.

## [0.2.5] - 2026-12-04

### Fixed
- **Dragging a project to a new place no longer shows an error.** The move was kept, but the save also tried to number General, which always stands first; the engine refused that one, and "Standalone chats are a group, not a project." appeared after the drop, with the list not read again. General is now left out of the save.
- **Rows in the project lists no longer grow under the pointer.** A chat row with a second line (a tag or a worktree) grew 2 pixels when its buttons showed; 0.2.4 fixed this for Pinned alone. Every row now keeps one height.

## [0.2.4] - 2026-12-04

### Fixed
- **Dragging in the sidebar works in the app.** Reordering pinned chats, a project's chats and projects, dropping a chat on another project, and dragging a chat into the middle to open it there often did nothing in Poly's window, because the drop was refused whenever you let go just as the pointer crossed into another part of what was under it (a row's title or second line, a tab). Every drop now lands where its mark shows.
- **Reordering pinned chats while they are grouped by project is kept.** The chat moved, then jumped back. A drop now switches Pinned to Manual order, keeping the order you see, with a way back to Group by project.
- **Pinned chats no longer change height under the pointer.** Each pinned row was 3 pixels shorter than when its buttons showed; it now keeps one height.
- **A terminal's last line is no longer hidden under the status bar.** Terminals sized themselves a few pixels too tall and too wide, so the prompt's line could sit partly under the status bar, or past the window's foot with the bar hidden, and the last column past the right edge. They now fit the room they have, and still refit when the bar shows or hides or the window changes size.

## [0.2.3] - 2026-12-04

### Fixed
- **A side chat opens again from Agents in the right panel.** When Poly reopened, the side chats you had open came back as tabs behind the one in front. If you closed one of those before looking at it, clicking its row in Agents did nothing until you restarted Poly, and the tab you closed came back the next time Poly opened. Closing a side chat's tab now always lets it go, whether you looked at it or not.

## [0.2.2] - 2026-12-04

### Fixed
- **Poly no longer crashes about two seconds after it opens.** The computer-use host's connection handler ran off the main thread inside a main-thread-only class, which Swift 6 stops at run time; 0.2.0 and 0.2.1 crashed as soon as the engine first connected.

## [0.2.1] - 2026-12-04

### Changed
- **Auto save is a setting, off by default**: an edited file shows a dot on its tab until it is saved, ⌘S saves it, and closing edited tabs asks Save / Don't Save / Cancel, once for several. Quit asks Save / Don't Save / Cancel when auto-save is off, and Save there also writes edits left in a chat that is no longer on screen; a file changed on disk meanwhile is not written over. Turn Auto save on in Settings › General, the file's menu or ⌘K.
- **Side chats behave like chats**: each is named by its own first message ("Side chat 2" until then), not its parent's name; its tab and its row in Agents have a chat's menu (rename, open in terminal, copy, delete); its tab says "Side chat · Claude"; the ones you had open come back with the window, at the end or where you left them; it no longer counts its parent's spend. `/side <question>` opens one and asks in one step (if it can't, your question goes back in the box), and "Add to main chat" puts a side chat's selected text in the main chat's box. New side chat, Fork chat… and the Fork dialog each say what they make.
- **The message rail**: a mark down the left of a long chat for each of your messages, at its place, the one you are reading highlighted; hover to see it, click to go to it. Side chats have it too.
- **Easier to read**: secondary text and dividers are clearer in every theme, and buttons are filled, not outlines. If your theme was one of those removed in 0.2.0, Poly switches you to the closest one left and tells you once, by the theme's own name.
- **Tabs**: drop a dragged tab on any pane's middle, or near any of its four edges to split it there; dragging selects no text and shows no tooltip. Tabs shrink smoothly and truncate long names with an ellipsis while keeping the active tab and its × fully visible, and ‹ › buttons scroll a crowded row.
- **Narrow message boxes** keep the model's name and the mode in words as long as they fit, with nothing cut off, in the main chat and side chats alike.
- **Moving a chat to another folder** asks "Stop and move" first when it would stop the chat's work, a running reply included, and then moves it once that has stopped.
- **Claude in Chrome** follows Claude Code's own "Enabled by default" setting.
- The status bar names the permission mode in the message box's words, and the usage popup opens under what you clicked. The Live CUA tab shows its state once, at its top.

### Fixed
- **Cancel on "Sending…" really cancels**: a message the agent has not got yet is withdrawn; a reply it started is stopped and the message left out of what the next agent is told; a message added to a running reply is taken back where Claude still holds it; otherwise Poly says it was already given or finished. The stuck "Sending…" came from Poly's engine running while its files changed under it; the app now starts its engine from a copy of its files taken at launch, so changes reach it only when you reopen Poly, and a slow read gives up after 30 seconds with a reason instead of waiting forever.
- **Codex `/memories`** is back as Codex's own picker: turn memories on, choose whether to use and generate them, or reset them.
- **Codex `/goal`** works again, through Codex's own goal commands, with Codex's own words in the chat.
- **Antigravity**: a sub-agent you message while its chat is idle asks for permission on the chat's approval cards instead of Poly answering for you, and Full access is only passed to `agy` when you choose it in Poly.
- **Computer use**: the agent can no longer click Poly's own window or undo your Kill or Take over; Pause and Kill now stop screen reading and typing part-way; Kill tells you when it could not reach Poly's host; separate app instances no longer take over the main app's connection.
- **Claude's History** loads with the faster reading it had before 0.2.0.
- **A cancelled message reaches no agent later**: a side chat, the fork offered when another Codex client holds the thread, and Remote Control on a new side chat start from where the main chat resumes, without it; and a chat is named only from messages an agent received.
- **The engine copy taken at launch**: if Poly can't make it (its folder on another disk, or a disk that isn't APFS), Poly runs from the folder as before and tells you once; reinstalled packages make a new copy; builds from different folders keep separate copies; and copies no open Poly uses are deleted.

## [0.2.0] - 2026-12-04

### Added
- **Unified Sidebar & Status Bar**: Consolidated top navigation (`New chat`, `Search`, `History`), collapsible `Pinned` section with 1-click unpin and manual/recent/project-grouped layouts, tonal `Tags` bar with live counts and instant `Clear`/`+ Tag`, and `Settings` gear anchored in the bottom status bar.
- **Session Worktree Switcher & Sidebar Worktrees**: Composer worktree chip displays active checkout (`Local` / `Worktree · <name>`) and lists all project Git worktrees with branch/path details, `+ New worktree…`, and `Choose folder…`; supports dragging chats directly onto sidebar worktree rows and right-click `Switch worktree…`.
- **Effortless General (`~`) Chats**: Standalone projectless chats now default to `~` (`os.homedir()`), appear as `General` right at the top of the project picker, and have a dedicated 1-click `New general chat (~)` button beside `New chat`.
- **Self-Describing CLI Defaults & Switch Defaults**: Settings › Agents exposes `When switching agents` (`Use Settings defaults` vs `Use CLI default`) and surfaces each CLI's live default model/effort inline (e.g. `Default (Extra High)`), with reliable default-permissions propagation across Claude Code, Codex, and Antigravity (`agy acp`).
- **Instant WKWebView Hover Tooltips & Clear Tab Bar Controls**: Fast floating hover tooltips (220 ms initial, 0 ms across sibling icons) across toolbar, sidebar, composer, and message rail controls, plus a disambiguated `CLI` resume button and clearer tab bar icons.
- **Live CUA, Prompt Jump Rail, Side Chat Upgrades & Semantic Tokens**: Native macOS CUA streaming & zero-port Unix domain socket MCP bridge, floating prompt jump rail (`#message-rail`), Preact Live CUA view and semantic token system across 10 themes, and single-source SemVer bump script (`npm run version:bump`).

### Fixed
- **Stuck `Sending…` & Cross-Chat Lockout**: Scoped in-flight send/draft state strictly per chat, added `AbortController` support with a 30 s client timeout, inline `Cancel` button, `Esc`/`Stop` cancellation, `chatId` capture in task cards, and timeouts on `sessionRecord()` / `readWorkspace()` during turn delivery.
- **Settings & Accessibility Polish**: Improved WCAG AA contrast across all 10 themes, enforced a 12 px minimum font size, polished light themes, and verified zero-TCP-port compliance.

## [0.1.0] - 2026-11-30

### Added
- Initial Mac app and browser backup wrapping Claude Code, Codex, and ACP/Antigravity CLIs 1:1 headlessly with seamless mid-conversation harness and model switching.
- Multi-pane IDE tabs (Chat, Files, Changes, Terminal, Side chats), Git worktree lifecycle & Trash-safe recovery, SSH remote connections, History across CLIs, Schedules, and Customize.
