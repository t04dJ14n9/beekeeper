# Beekeeper: Notifier for Agent Swarms

An agent notifier to better swarm it: one small cross-platform widget for all your Claude Code, Codex and Cursor CLI sessions, on Windows and macOS, local and over SSH. It tells you when one has finished or needs you, and lets you answer without switching windows.

![A question from an agent appears as a card and is answered there](https://raw.githubusercontent.com/t04dJ14n9/beekeeper/main/docs/images/answer.gif)

## What it does

- **Answers from the card.** Allow or deny a command, or pick from a question's options. The card never takes your keyboard focus.
- **Queues what you missed.** Requests come first, then finished sessions you have not looked at. Nothing pops up for a session already on your screen (on a Mac, only for sessions in VS Code so far). Only the latest shows in full. Click an earlier one to unfold it.
- **Knows what you have read.** Going to a session in VS Code removes its result. VS Code does not tell of a click into a terminal that was the active one already, or away from it into a preview or settings tab, so while a preview or settings tab is open the card stays or comes anyway. In tmux it knows, with `set -s focus-events on` in `~/.tmux.conf`. Attach again after you add it.
- **Lists every session.** Click the menu bar icon on a Mac. On Windows, click the tray icon. Or run **Beekeeper: Show Sessions** from the Command Palette.
- **Goes there.** Click a session to bring up its VS Code terminal, tmux pane, chat, or tab in Windows Terminal or the Mac's Terminal. For other terminals on a Mac it brings up the app, not the exact window.
- **Stays out of the way.** News comes as a normal notification of Windows or macOS. Click it to go to a finished session, or to open the card of a request. The cards never open by themselves: if you do not allow Beekeeper's notifications, only the number on the icon tells you. Open cards fold after 10 seconds, or when you click Hide, and on a Mac also when you click another window.
- **Fits your screen.** Drag an edge or a corner to resize it. It remembers the size.
- **Easy to read.** Results, plans and questions show as formatted Markdown. Commands show exactly as they will run.
- **Makes a sound, if you like.** Turn on `beekeeper.sound` for two soft notes: rising when an agent waits for you, falling when one has finished.

On a Mac the cards hang from the menu bar icon, and on Windows they open above the tray icon. It follows your light or dark theme:

![On a Mac, cards with a command and a formatted result under the menu bar icon, in light and dark](https://raw.githubusercontent.com/t04dJ14n9/beekeeper/main/docs/images/themes.png)

*The sessions are made up and the backgrounds drawn. The recording shows the widget on Windows, from before its cards moved to the tray icon.*

## Get started

1. Install this extension on your PC or Mac.
2. Run **Beekeeper: Install Hooks on This Machine** from the Command Palette. It asks first, keeps your other hooks and saves a backup. In Codex, trust the hooks with `/hooks`.
3. When you open an SSH window, Beekeeper offers to set up that host. Click **Set Up**: it installs its host part there, then asks before adding its hooks.

After an update from 0.6 or older, do step 2 once more, on this computer and in a window of each SSH host. Claude has a new hook, for a turn that ends in an API error or a usage limit.

The widget runs on Windows (x64) and on Macs with Apple silicon and macOS 14.5 or later. Agents can run on Windows, on macOS, or on Linux over Remote-SSH.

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
