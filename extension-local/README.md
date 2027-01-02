# Beekeeper: Notifier for Agent Swarms

**Get notified in VS Code when an agent finishes or needs you.** Click **Open** to jump to the right chat, terminal or tmux pane, even in another window. On macOS and Windows, Beekeeper tracks Claude Code, Codex and Cursor Agent CLI (`cursor-agent`) locally and over Remote-SSH.

![VS Code shows a question about payment retries and a finished Codex task. Each notification has its own Open button.](https://raw.githubusercontent.com/t04dJ14n9/beekeeper/main/docs/images/vscode.png)

## Find a session

Click the status bar count to search by session, project or host. Here, two of five sessions have updates. Watch the count change from `2/5` to `3/5` as **Add receipt emails** moves from **Working** to **Finished**.

![The selected Cursor session moves from Working to Finished and the status bar count changes from 2/5 to 3/5.](https://raw.githubusercontent.com/t04dJ14n9/beekeeper/main/docs/images/sessions.gif)

Pick a session to go to it. If you closed its window or terminal, Beekeeper tries to reopen it and resume the session. After 5 hours without activity, a session becomes idle. After 24 hours, it leaves the list.

## Answer from a card

Run **Beekeeper: Show Sessions** from the Command Palette or click the speech bubbles in the session list. You can answer Claude Code questions and approve or deny commands from Claude Code and Codex. Click a finished task to read its result.

<p align="center">
  <img src="https://raw.githubusercontent.com/t04dJ14n9/beekeeper/main/docs/images/answer.gif" alt="Selecting exponential backoff in Claude Code, submitting the answer and expanding the test results." width="390">
  <img src="https://raw.githubusercontent.com/t04dJ14n9/beekeeper/main/docs/images/approval.png" alt="A Codex command with Allow, Deny and Open buttons above a checkout result." width="390">
</p>

*Screenshots and GIFs use sample sessions on macOS.*

## When Beekeeper stays quiet

Beekeeper tries to skip notifications for the chat, terminal or tmux pane you’re watching, including `cursor-agent` in a VS Code terminal. If you switch away from an unanswered request, Beekeeper alerts you then. A new result never replaces a pending request.

Detection is best effort. If a chat might be visible in the side bar, Beekeeper keeps its result in the list and still alerts you to requests. For tmux, add `set -s focus-events on` to `~/.tmux.conf` and reattach.

Sound and the menu bar or tray icon are off by default. The list opens only when you ask.

## Get started

1. Install this extension on your PC or Mac.
2. Run **Beekeeper: Install Hooks on This Machine** from the Command Palette. It asks first, keeps your other hooks and saves a backup. In Codex, trust the hooks with `/hooks`.
3. When you open an SSH window, Beekeeper offers to set up that host. Click **Set Up**: it installs its host part there, then asks before adding its hooks.
4. Only for the notifications of macOS: allow Beekeeper in each Focus you use, Do Not Disturb included, or they go to Notification Center without a banner. In **System Settings → Focus**, choose the Focus, then **Allowed Apps → Add**. If Beekeeper is not listed, quit System Settings and look again.

After an update from 0.13 or older, do step 2 once more, on this computer and in a window of each SSH host. There are new ones: in Claude for a turn that is interrupted or ends in an API error or a usage limit, and in Codex for its questions.

Since 0.14 the icon is hidden and the notifications come in VS Code. To have them as before, turn on `beekeeper.showIcon` and set `beekeeper.notifications` to `system`.

The widget runs on Windows (x64) and on Macs with Apple silicon and macOS 14.5 or later. Agents can run on Windows, on macOS, or on Linux over Remote-SSH.

## Settings

| Setting | Default | |
|---|---|---|
| `beekeeper.notifications` | `vscode` | `system` uses the notifications of macOS or Windows, which you also see outside VS Code. They come anyway while VS Code is closed. |
| `beekeeper.showIcon` | off | An icon in the menu bar or tray that counts your sessions: `2/5` means that two of five have something for you. Windows shows only the first number. |
| `beekeeper.sound` | off | Two soft notes: rising when an agent waits for you, falling when one has finished. |
| `beekeeper.foldAfterSeconds` | 10 | When the list closes by itself. |

## What each agent supports

| | Claude Code | Codex | Cursor CLI |
|---|---|---|---|
| Says when it has finished | Yes | Yes | Yes |
| Allow or deny from the card | Yes | Yes | No |
| Answer a question from the card | Yes | No | No |

## Uninstall

Uninstall the extension and restart VS Code: it then removes its hooks from this computer. On each SSH host, uninstall **Beekeeper (host)**, run **Remote-SSH: Kill VS Code Server on Host...** and connect once more. Afterwards you can delete `~/.beekeeper`, and `~/.agent-notifier` from before 0.7.1. On Windows, `t04dj14n9.beekeeper` in the registry under `HKCU\Software\Classes\AppUserModelId`, which gives the notifications their name, can go too.

To do it by hand, or if you only disable the extension, delete the entries whose command contains `.beekeeper/hook`, or `.agent-notifier/hook` from before 0.7.1, from `~/.claude/settings.json`, `~/.codex/hooks.json` and `~/.cursor/hooks.json`.

## Privacy

Everything stays between your own computer and your SSH hosts. The widget listens on `127.0.0.1` only and needs a random token. It sends no data anywhere else.

[Source, details and a standalone version](https://github.com/t04dJ14n9/beekeeper)
