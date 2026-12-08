# Computer & browser use

Computer & Browser Use in Poly is **strictly opt-in**. Nothing runs in the background, no helper launches, and no computer-use tool is exposed to any agent until you enable it in **Settings › General › Computer & Browser Use**.

Native macOS desktop Computer Use requires the Mac app (`Poly.app`); it is not available in the browser backup (`npm start`) or on remote SSH hosts.

## How Poly Native macOS CUA works

When you turn on **Poly Native macOS CUA** for one or more agents (Claude, Codex, or Antigravity):

1. Poly registers its `poly-cua` stdio MCP server in each chosen CLI's native MCP settings.
2. macOS launches Poly's bundled helper app (`Contents/Helpers/PolyCUA.app`) as a standalone accessory process with no Dock icon and no window.
3. `PolyCUA` listens exclusively on a mode-`0600` local Unix domain socket (`~/Library/Caches/Poly/cua.sock`, or `cua-<hash>.sock` for a custom `POLY_DATA`) authenticated with a per-launch mode-`0600` bearer token — **zero TCP ports are opened**.
4. Enabled agents gain four MCP tools:
   - `cua_apps`: list running desktop apps and visible windows (excluding protected apps).
   - `cua_snapshot`: read a compact Accessibility tree (`AXUIElement`) with stable `@e1`, `@e2`, … element refs and an optional scaled `ScreenCaptureKit` JPEG preview.
   - `cua_act`: send non-focus-stealing background input (`click`, `doubleClick`, `rightClick`, `type`, `key`, `scroll`) directly to the target process via `CGEvent.postToPid` without stealing your cursor or active window.
   - `cua_status`: check live session state and macOS permission status.
5. `PolyCUA` quits automatically as soon as you turn **Poly Native macOS CUA** off for every agent, or whenever you quit Poly.

## Grant macOS permissions

Because `PolyCUA` runs as its own helper app, macOS scopes permissions to **PolyCUA** rather than to all of Poly:

1. In **Settings › General › Computer & Browser Use**, turn on **Poly Native macOS CUA** for your chosen agent(s).
2. Under **macOS permissions & live viewer**, grant **Accessibility** and **Screen Recording** to **PolyCUA** in macOS **System Settings › Privacy & Security**. Clicking **Open Settings** takes you directly to each privacy pane.
3. Click the refresh button to verify both permissions show **Granted**.

## Live CUA Viewer & human controls

Open the **Live CUA Viewer** tab from **Settings › General › Computer & Browser Use › Open Live Viewer** or via `⌘K` → `Open Live CUA Viewer`.

While a session is active, the viewer displays the live state (**Active**, **Paused**, **Human takeover**, **Stopped**, or **Idle**), target app, last action, and latest scaled preview frame (updating only while active and visible so idle CPU stays at zero):

- **Pause / Resume:** temporarily pause agent desktop actions and resume when ready.
- **Take Over / Resume Agent:** pause automation so you can handle a sign-in, MFA prompt, or CAPTCHA yourself, then click **Resume Agent** to hand control back.
- **Stop (`Esc`) — immediate kill switch:** press **Escape** at any time during an active Computer Use session (or click **Stop**) to halt all agent actions immediately. Actions remain locked until you explicitly click **Resume Agent**.

## Built-in safety deny-list

`PolyCUA` enforces a hard-coded security deny-list and refuses to inspect or send input to:

- **Poly and PolyCUA themselves** — an agent can never read Poly's window, approve its own prompts, or override your kill switch.
- **Credential managers & system security apps** — Keychain Access, Apple Passwords, 1Password, Bitwarden, KeePassXC, Dashlane, LastPass, Proton Pass, System Settings / System Preferences, `SecurityAgent`, and macOS local authentication / authorization prompts.
- **Terminal password prompts** — Apple Terminal and iTerm2 whenever macOS Secure Input is active or a `password:`, `passphrase`, `sudo`, Keychain, Touch ID, PIN, or authentication prompt is visible.

## Browser automation & companion presets

In addition to **Poly Native macOS CUA**, **Settings › General › Computer & Browser Use** checks local prerequisites and provides opt-in controls for browser and desktop tools:

- **Claude in Chrome:** toggles Claude Code's native Chrome integration setting (matching `/chrome`).
- **Codex Browser Use / Codex Computer Use:** toggles Codex's native policy switches when supported by your installed Codex CLI.
- **Chrome DevTools (Live Chrome):** per-agent MCP preset connecting to live Chrome 144+ via `--autoConnect`.
- **agent-browser** (`npm install -g agent-browser`) and **Playwright CLI** (`npm install -g @playwright/cli`): CLI browser automation tools that Poly detects and can install in a terminal tab.
- **Peekaboo MCP:** per-agent MCP preset for Peekaboo desktop capture and input.

---

See also: [Settings, providers & extensions](settings-and-providers.md) · [Shortcuts & troubleshooting](shortcuts-and-troubleshooting.md)
