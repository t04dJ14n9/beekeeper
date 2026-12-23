# Beekeeper: Notifier for Agent Swarms

An agent notifier to better swarm it: one small Windows widget for all your Claude Code, Codex and Cursor CLI sessions, on your PC and over SSH. It tells you when one has finished or needs you, and lets you answer without switching windows.

![A question from an agent appears as a card and is answered there](https://raw.githubusercontent.com/t04dJ14n9/beekeeper/main/docs/images/answer.gif)

## What it does

- **Answers from the card.** Allow or deny a command, or pick from a question's options. The card never takes your keyboard focus.
- **Queues what you missed.** Requests come first, then finished sessions you have not looked at. Nothing pops up for a session already on your screen.
- **Lists every session.** Click the tab at the edge of the screen or the tray icon.
- **Goes there.** Click a session to bring up its VS Code terminal, tmux pane, Windows Terminal tab or chat.
- **Stays out of the way.** Cards fold after 10 seconds, or when you click Hide.

![Cards fold to the edge of the screen, and the list shows every session](https://raw.githubusercontent.com/t04dJ14n9/beekeeper/main/docs/images/sessions.gif)

It follows your light or dark theme:

![The widget in light and dark](https://raw.githubusercontent.com/t04dJ14n9/beekeeper/main/docs/images/themes.png)

*The recordings show the real widget with made-up sessions, on a drawn background.*

## Get started

1. Install this extension on your Windows PC. It brings **Beekeeper (host)** with it.
2. Run **Beekeeper: Install Hooks on This Machine** from the Command Palette. It asks first, keeps your other hooks and saves a backup. In Codex, trust the hooks with `/hooks`.
3. When you open an SSH window, Beekeeper offers to set up that host. Click **Set Up**: it installs **Beekeeper (host)** there, then asks before adding its hooks.

The widget runs on Windows (x64). Agents can run on Windows, or on Linux over Remote-SSH.

## What each agent supports

| | Claude Code | Codex | Cursor CLI |
|---|---|---|---|
| Says when it has finished | Yes | Yes | Yes |
| Allow or deny from the card | Yes | Yes | No |
| Answer a question from the card | Yes | No | No |

## Privacy

Everything stays between your PC and your own SSH hosts. The widget listens on `127.0.0.1` only and needs a random token. It sends no data anywhere else.

[Source, details and a standalone version](https://github.com/t04dJ14n9/beekeeper)
