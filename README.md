# Beekeeper: Notifier for Agent Swarms

**Get notified in VS Code when an agent finishes or needs you.** Click **Open** to jump to the right chat, terminal or tmux pane, even in another window. On macOS and Windows, Beekeeper tracks Claude Code, Codex and Cursor Agent CLI (`cursor-agent`) locally and over Remote-SSH.

[Install from the VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=t04dj14n9.beekeeper) · [Set up hooks](#with-vs-code) · [Agent support](#what-works-with-what)

![VS Code shows a question about payment retries and a finished Codex task. Each notification has its own Open button.](docs/images/vscode.png)

## Find a session

Click the status bar count to search by session, project or host. Here, two of five sessions have updates. Watch the count change from `2/5` to `3/5` as **Add receipt emails** moves from **Working** to **Finished**.

![The selected Cursor session moves from Working to Finished and the status bar count changes from 2/5 to 3/5.](docs/images/sessions.gif)

Pick a session to go to it. If you closed its window or terminal, Beekeeper tries to reopen it and resume the session. After 5 hours without activity, a session becomes idle. After 24 hours, it leaves the list.

## Answer from a card

Run **Beekeeper: Show Sessions** from the Command Palette or click the speech bubbles in the session list. You can answer Claude Code questions and approve or deny commands from Claude Code and Codex. Click a finished task to read its result.

<p align="center">
  <img src="docs/images/answer.gif" alt="Selecting exponential backoff in Claude Code, submitting the answer and expanding the test results." width="390">
  <img src="docs/images/approval.png" alt="A Codex command with Allow, Deny and Open buttons above a checkout result." width="390">
</p>

*Screenshots and GIFs use sample sessions on macOS.*

## When Beekeeper stays quiet

Beekeeper tries to skip notifications for the chat, terminal or tmux pane you’re watching, including `cursor-agent` in a VS Code terminal. If you switch away from an unanswered request, Beekeeper alerts you then. A new result never replaces a pending request.

Detection is best effort. If a chat might be visible in the side bar, Beekeeper keeps its result in the list and still alerts you to requests. For tmux, add `set -s focus-events on` to `~/.tmux.conf` and reattach.

Sound and the menu bar or tray icon are off by default. The list opens only when you ask.

## Settings

| Setting | Default | |
|---|---|---|
| `beekeeper.notifications` | `vscode` | `system` uses the notifications of macOS or Windows, which you also see outside VS Code. They come anyway while VS Code is closed. |
| `beekeeper.showIcon` | off | An icon in the menu bar or tray that counts your sessions: `2/5` means that two of five have something for you. Windows shows only the first number. |
| `beekeeper.sound` | off | Two soft notes: rising when an agent waits for you, falling when one has finished. |
| `beekeeper.foldAfterSeconds` | 10 | When the list closes by itself. |

## How it works

```mermaid
graph TB
  subgraph host[SSH host]
    A[Agent] --> H[Hook]
    H <--> R[Host extension]
  end
  subgraph pc[Your PC or Mac]
    L[Local extension] <--> W[Widget]
    W <--> S[Local reporter]
    S <--> K[Hook]
    B[Agent] --> K
  end
  R <-->|VS Code connection| L
```

The agent runs a small hook when it finishes or needs you. On an SSH host, the message travels through the connection VS Code already has, so there are no extra ports or tunnels. On your own computer it works even with VS Code closed.

What happens when an agent asks:

```mermaid
sequenceDiagram
  participant A as Agent
  participant H as Hook
  participant W as Widget
  participant U as You
  A->>H: May I run this command?
  H->>W: Show a card
  alt You answer the card
    U->>W: Allow
    W->>H: Allow
    H->>A: Allow
  else You go to the session
    U->>A: Answer in the terminal
    H->>W: Remove the card
  end
```

Folding or ignoring a card never answers it. If the widget is not running, the agent asks in its terminal as usual.

## What works with what

| | Claude Code | Codex | Cursor CLI |
|---|---|---|---|
| Finished cards, session list, open the session | Yes | Yes | Yes |
| Allow or deny | Yes | Yes. Its own prompt appears once you look at the session in VS Code, click Open or dismiss the card | No, its hooks do not say when approval is needed |
| Multiple-choice questions | Yes | The card shows them, but the answer goes in Codex | No |
| Approvals reviewed automatically | Not applicable | No card | No card |

Other agents, such as CodeBuddy, Copilot CLI and opencode, are not supported yet. [docs/AGENTS.md](docs/AGENTS.md) lists what each one allows.

The widget runs on Windows (x64) and on Macs with Apple silicon and macOS 14.5 or later. Agents can run on Windows, on macOS, or on Linux over Remote-SSH. Known gaps are listed in the [design notes](docs/DESIGN.md#status).

## Install

Pick one. Both show the same widget.

### With VS Code

Needed for agents on SSH hosts, and for opening a session's VS Code terminal or chat.

1. Install [Beekeeper](https://marketplace.visualstudio.com/items?itemName=t04dj14n9.beekeeper) from the Marketplace.
2. Run **Beekeeper: Install Hooks on This Machine** from the Command Palette.
3. When you open an SSH window, Beekeeper offers to set up that host. Click **Set Up**: it installs its host part there, then asks before adding its hooks. For WSL or a container, run the same command as in step 2 in its window.
4. Only for the notifications of macOS: allow Beekeeper in each Focus you use, Do Not Disturb included, or they go to Notification Center without a banner. In **System Settings → Focus**, choose the Focus, then **Allowed Apps → Add**. If Beekeeper is not listed, quit System Settings and look again.

Nothing else is needed: the hooks can use the Node.js that comes with VS Code.

### Standalone (Windows)

For agents in plain terminals on this PC, without the extension. A Mac needs the extension for now.

1. Download `Beekeeper.exe` from the [latest release](https://github.com/t04dJ14n9/beekeeper/releases/latest) and put it where it can stay.
2. Run it. It asks before adding its hooks. The file is not signed, so Windows may warn you first.
3. To keep it running, right-click its tray icon and choose **Start at login**. Otherwise a hook starts it when an agent needs you. If no cards come after you chose **Quit**, run `Beekeeper.exe` once more.

It needs Node.js, or VS Code installed (it does not have to be open).

### Hooks

The hooks go into Claude's settings, and into those of Codex and Cursor if `~/.codex` or `~/.cursor` exists. In Codex, review and trust them with `/hooks`; until then they do not run. If a tool such as chezmoi manages your Claude settings, add the hooks there instead (on Windows, use `hook.cmd`):

```json
{
  "hooks": {
    "Stop": [{ "hooks": [{ "type": "command", "command": "\"$HOME/.beekeeper/hook\"", "timeout": 10 }] }],
    "StopFailure": [{ "hooks": [{ "type": "command", "command": "\"$HOME/.beekeeper/hook\"", "timeout": 10 }] }],
    "Interrupt": [{ "hooks": [{ "type": "command", "command": "\"$HOME/.beekeeper/hook\"", "timeout": 10 }] }],
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "\"$HOME/.beekeeper/hook\"", "timeout": 10 }] }],
    "SessionEnd": [{ "hooks": [{ "type": "command", "command": "\"$HOME/.beekeeper/hook\"", "timeout": 10 }] }],
    "PermissionRequest": [{ "hooks": [{ "type": "command", "command": "\"$HOME/.beekeeper/hook\"", "timeout": 86400 }] }]
  }
}
```

Sessions started before the hooks were added appear in the list but send no cards.

After an update from 0.13 or older, add the hooks once more, on this computer and in a window of each SSH host. There are new ones: in Claude for a turn that is interrupted or ends in an API error or a usage limit, and in Codex for its questions.

Since 0.14 the icon is hidden and the notifications come in VS Code. To have them as before, turn on `beekeeper.showIcon` and set `beekeeper.notifications` to `system`.

Up to 0.7.0 the hooks were in `~/.agent-notifier`. Those entries keep working. Adding the hooks once more changes them to `~/.beekeeper`, and Codex then asks you to review them again.

## Uninstall

Uninstall the extension and restart VS Code: it then removes its hooks from this computer. On each SSH host, uninstall **Beekeeper (host)**, run **Remote-SSH: Kill VS Code Server on Host...** and connect once more. Afterwards you can delete `~/.beekeeper`, and `~/.agent-notifier` from before 0.7.1. On Windows, `t04dj14n9.beekeeper` in the registry under `HKCU\Software\Classes\AppUserModelId`, which gives the notifications their name, can go too.

To do it by hand, or if you only disable the extension, delete the entries whose command contains `.beekeeper/hook`, or `.agent-notifier/hook` from before 0.7.1, from `~/.claude/settings.json`, `~/.codex/hooks.json` and `~/.cursor/hooks.json`.

For the standalone version, turn off **Start at login**, quit it, and delete the entries by hand.

## Build

With Node.js and the tools for [Windows](docs/DESIGN.md#set-up-windows) or a [Mac](docs/DESIGN.md#set-up-a-mac) installed:

```sh
npm install && npm --prefix widget install
npm test
cd extension-local && npm run package   # builds the widget too
cd ../widget/src-tauri && cargo test    # the widget's own tests, on Windows
```

Install the package with `code --install-extension <file> --do-not-sync`. Otherwise Settings Sync soon puts back the version from the Marketplace.

To try the widget with made-up events, start `widget/src-tauri/target/release/agent-notifier-widget --on-demand` (`.exe` on Windows) and run `npm run send` in `widget/` within 15 seconds. It exits 15 seconds after its last connection closes.

See [docs/DESIGN.md](docs/DESIGN.md) for the design, and [docs/PUBLISHING.md](docs/PUBLISHING.md) for releases.

## Licence

[MIT](LICENSE)
