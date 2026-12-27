# Beekeeper: Notifier for Agent Swarms

An agent notifier to better swarm it: one small cross-platform widget for all your Claude Code, Codex and Cursor CLI sessions, on Windows and macOS, local and over SSH. It shows them all in one list, tells you when one needs you, and lets you answer without switching windows.

![A question from an agent appears as a card and is answered there](https://raw.githubusercontent.com/t04dJ14n9/beekeeper/main/docs/images/answer.gif)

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

![On a Mac, a request and four other sessions in the list under the menu bar icon, in light and dark](https://raw.githubusercontent.com/t04dJ14n9/beekeeper/main/docs/images/themes.png)

*The sessions are made up and the backgrounds drawn. The recording shows the widget on Windows, from before it had one list at the tray icon.*

## Get started

1. Install this extension on your PC or Mac.
2. Run **Beekeeper: Install Hooks on This Machine** from the Command Palette. It asks first, keeps your other hooks and saves a backup. In Codex, trust the hooks with `/hooks`.
3. When you open an SSH window, Beekeeper offers to set up that host. Click **Set Up**: it installs its host part there, then asks before adding its hooks.
4. If you use the notifications of macOS, allow Beekeeper in each Focus you use, Do Not Disturb included, or they go to Notification Center without a banner. In **System Settings → Focus**, choose the Focus, then **Allowed Apps → Add**. If Beekeeper is not listed, quit System Settings and look again.

After an update from 0.13 or older, do step 2 once more, on this computer and in a window of each SSH host. There are new ones: in Claude for a turn that is interrupted or ends in an API error or a usage limit, and in Codex for its questions.

Since 0.14 the icon is hidden and the notifications come in VS Code. To have them as before, turn on `beekeeper.showIcon` and set `beekeeper.notifications` to `system`.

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
