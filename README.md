# Poly

One Mac app for Claude Code, Codex and the other coding agents you already use, with one conversation that moves
between them.

**[Download Poly for Mac](https://github.com/IluvatarLabs/poly/releases/latest)**

## Why Poly

- **The best harness switch in the world.** Pick another agent's model and send: the same conversation carries on
  there, context and all. The new agent is told what its session has not seen, and you can read and edit that note
  before it goes. When an agent hits its usage limit, Poly offers the next one or switches by itself, as you choose,
  and the conversation carries on.
- **Your own CLIs, one to one.** Poly runs Claude Code, Codex and Antigravity as their own CLIs, with your settings,
  hooks, MCP servers and sign-ins. Nothing of Poly's is added to what they receive unless you turn it on: outside a
  switch, each agent gets exactly what its own CLI would send.
- **An IDE where chat is one kind of tab.** Terminals, your project's files and an editor, Git, pull requests and
  worktrees sit in split panes and tabs around the chat.

## Install

1. Download `Poly-<version>.zip` from the [latest release](https://github.com/IluvatarLabs/poly/releases/latest).
2. Open it, and move **Poly** to your **Applications** folder, so that it can update itself.
3. Open Poly.

Poly uses the coding agents installed on your Mac, signed in as you signed them in. There is no Poly account. If no
agent is installed, Poly shows the ones it can install for you.

## What you need

- macOS 26 or later, on a Mac with Apple silicon.
- At least one coding agent, installed and signed in: [Claude Code](https://code.claude.com/docs),
  [Codex](https://github.com/openai/codex), Antigravity, or any other agent that speaks the
  [Agent Client Protocol](https://agentclientprotocol.com), such as OpenCode, Cursor, GitHub Copilot CLI, Kilo or Pi.
- Git, for worktrees and changes; `gh` or `glab` for pull requests and merge requests, if you use them.

## Updates

Poly keeps itself up to date. It checks for a new version in the background and installs it when you quit. To be
asked first, turn off **Update automatically** in Settings › General. To check now, choose **Poly › Check for
Updates…**.

## Source code

Coming to this repository.

## Cost

Poly is free. Some providers pay Poly when a person signs up through its link, and the app says so wherever a link is
Poly's; a person's own key for the same provider works as any other.

## Licence

Poly is licensed under the [Apache License 2.0](LICENSE). The app carries other projects' code under their own
licences; their notices are inside the app, in `Poly.app/Contents/Resources/licenses`.
