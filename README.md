# Beekeeper: Notifier for Agent Swarms

An agent notifier to better swarm it: one small cross-platform widget for all your Claude Code, Codex and Cursor CLI sessions, on Windows and macOS, local and over SSH. It shows them all in one list, tells you when one needs you, and lets you answer without switching windows.

![A question from an agent appears as a card and is answered there](docs/images/answer.gif)

## What it does

- **Answers from the card.** Allow or deny a command, or pick from a question's options. The card never takes your keyboard focus.
- **Lists every session.** Those that wait for you come first and are highlighted. Then come the finished ones you have not looked at, in bold: click one to read its result. Below them are the ones at work and the idle ones. Run **Beekeeper: Show Sessions** from the Command Palette, or click the icon if you show it.
- **Counts them on an icon, if you like.** Turn on `beekeeper.showIcon` to have one in the menu bar of a Mac or in the tray of Windows. `2/5` in the menu bar of a Mac means that two of five sessions have something for you, and `5` that none has. The tray icon on Windows shows only the first number. The icon changes while an agent waits for you.
- **Knows what you have read.** Going to a session in VS Code marks its result as read, and nothing is sent for a session already on your screen (on a Mac, only for sessions in VS Code so far). VS Code does not tell of a click into a terminal that was the active one already, or away from it into a preview or settings tab, so while a preview or settings tab is open the card stays or comes anyway. In tmux it knows, with `set -s focus-events on` in `~/.tmux.conf`. Attach again after you add it.
- **Goes there.** Click a session to bring up its VS Code terminal, tmux pane, chat, or tab in Windows Terminal or the Mac's Terminal. For other terminals on a Mac it brings up the app, not the exact window.
- **Stays out of the way.** You get a notification in the VS Code window you used last whenever a session has finished, was interrupted or needs you. Click **Open** on it to go to the session. While VS Code is closed, a normal notification of Windows or macOS comes instead. The list never opens by itself. The list closes after 10 seconds, or when you click Hide, and on a Mac also when you click another window.
- **Notifies outside VS Code, if you like.** You see the notifications in VS Code only while you are there. Set `beekeeper.notifications` to `system` to always get those of Windows or macOS. If you do not allow them, or a Focus on your Mac silences them, only the icon and the list tell you.
- **Fits your screen.** Drag an edge or a corner to resize it. It remembers the size.
- **Easy to read.** Results, plans and questions show as formatted Markdown. Commands show exactly as they will run.
- **Makes a sound, if you like.** Turn on `beekeeper.sound` for two soft notes: rising when an agent waits for you, falling when one has finished.

The list opens at the top right on a Mac and at the bottom right on Windows, or at the icon if you show it. It follows your light or dark theme:

![On a Mac, a request and four other sessions in the list under the menu bar icon, in light and dark](docs/images/themes.png)

*The sessions are made up and the backgrounds drawn. The recording shows the widget on Windows, from before it had one list at the tray icon.*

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
4. If you use the notifications of macOS, allow Beekeeper in each Focus you use, Do Not Disturb included, or they go to Notification Center without a banner. In **System Settings → Focus**, choose the Focus, then **Allowed Apps → Add**. If Beekeeper is not listed, quit System Settings and look again.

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
