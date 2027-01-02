# Beekeeper: Notifier for Agent Swarms

**Manage many agents with VS Code's own notifications.** Beekeeper tells you when a Claude Code, Codex or Cursor CLI session finishes or needs you, and takes you there in one click. Local and over SSH, on Windows and macOS.

![The list of sessions in light and dark: a request to allow or deny, and four other sessions](https://raw.githubusercontent.com/t04dJ14n9/beekeeper/main/docs/images/themes.png)

*Made-up sessions, shown with the optional menu bar icon.*

## Features

- **Notified in VS Code.** A session that finishes, stops or asks for something shows as a VS Code notification. Click **Open** to go to its terminal, tmux pane or chat, in whichever window it is. An unanswered request takes priority over a completion from the same session.
- **Every session in the status bar.** `2/5` there means that two of five have something for you. Click it for the list, those that need you first, and pick one to go straight to it: Claude Code and Codex in terminals, tmux or their extensions, and Cursor CLI, on this computer and on your SSH hosts. If its window or terminal is closed, Beekeeper opens it again and resumes the session in its extension or terminal. A session is active for 5 hours after it last did something, then idle. After 24 hours it is left out until it does something again.
- **Answers in place.** **Beekeeper: Show Sessions** opens a small window where you allow, deny or pick an option, without leaving what you are doing.
- **Quiet.** No icon, no sound, and the list never opens by itself.

Beekeeper tries to stay quiet for the chat, terminal or tmux pane you’re watching, including `cursor-agent` in a VS Code terminal. This is best effort. If a chat may be in the side bar, Beekeeper keeps its result in the list and still alerts you to requests. If you leave a visible request unanswered and switch away, it alerts you then. In tmux, `set -s focus-events on` in `~/.tmux.conf` helps. Attach again after you add it.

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
