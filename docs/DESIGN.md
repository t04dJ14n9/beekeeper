# Design

How Beekeeper works, what was learned about each agent, and what is still open.

## Parts

One extension runs on only one side of an SSH connection, so there are two halves. Only the local extension is published. In a local window it runs the host half itself. For remote hosts it carries the host half as a package: it offers to install that in an SSH window, and replaces it there when the versions differ.

```mermaid
graph LR
  subgraph Linux host
    A[Claude Code] --> H[hook.js]
    H <--> F[Files in ~/.beekeeper]
    F <--> R[Host extension]
  end
  subgraph Your PC or Mac
    U[Local extension] <--> W[Widget]
    W <--> S[standalone.js]
    S <--> G[Files in ~/.beekeeper]
    G <--> K[hook.js]
    K --- C[Claude Code]
  end
  R <-->|VS Code commands| U
```

- **`extension-host/src/hook.ts`:** Claude runs it for `Stop`, `StopFailure`, `Interrupt`, `UserPromptSubmit`, `SessionEnd` and `PermissionRequest`. It writes an item file. For a permission request it then waits for an answer file, or for the session to stop waiting. On the PC it starts the widget when nothing else has.
- **`extension-host/src/core.ts`:** the reporter. It watches the item files and Claude's session files, and sends changes. It runs in the host extension, and in `standalone.js` for the PC. Several copies can run at once.
- **`extension-host/src/extension.ts`** (`extensionKind: ["workspace"]`): the reporter, plus what only VS Code knows: which session is on screen, and how to open one.
- **`extension-local/`** (`extensionKind: ["ui"]`): starts one widget for all windows, relays messages and raises its window. VS Code routes `executeCommand` between the two sides, so no extra SSH tunnel is needed.
- **`widget/`:** a Tauri 2 app shipped inside the local extension. The page holds all state. Rust handles the window, tray and socket.

### Messages

`messages.d.ts` holds the types. One JSON object per line between the local extension and the widget:

```jsonc
// to the widget
{"type":"config","foldAfterSeconds":10,"sound":false,"showIcon":false,"notifications":"vscode"}
{"type":"finished","id":"…","host":"…","sessionId":"…","project":"…","title":"…","prompt":"…","text":"…"}  // prompt: the start of what the user last sent, if known
{"type":"question","id":"…","host":"…","sessionId":"…","project":"…","questions":[/* Claude's questions array */]}
{"type":"permission","id":"…","host":"…","sessionId":"…","project":"…","tool":"Bash","detail":"touch a.txt"}
{"type":"open","host":"…","ids":["…"]}            // first after connecting. Other connected reporters can still vouch for a card
{"type":"sessions","host":"…","sessions":[{"sessionId":"…","name":"…","project":"…","status":"busy"}]}
{"type":"withdraw","host":"…","id":"…"}          // answered elsewhere: remove the card
{"type":"viewing","host":"…","sessionIds":["…"],"shown":["…"],"sidebar":"…"}  // this window shows these sessions now. sessionId has the first, for a widget before 0.15.8. shown: those when it last had the focus. Optional sidebar: a possible chat that quiets only the result

// from the widget
{"type":"answer","host":"…","id":"…","answers":{"Which color?":"Green"}}
{"type":"decision","host":"…","id":"…","allow":true}
{"type":"reveal","host":"…","sessionId":"…","id":"…"}  // no id when opened from the session list
{"type":"dismiss","host":"…","id":"…"}
{"type":"quit"}                                   // the user chose Quit: don't start the widget again
{"type":"notify","host":"…","id":"…","sessionId":"…","title":"…","subtitle":"…","body":"…","stays":true}  // to one window: show it there, in place of the last one of that session
{"type":"unnotify","host":"…","sessionId":"…"}    // close it
{"type":"list","sessions":[{"host":"…","sessionId":"…","title":"…","from":"…","status":"waiting"}]}  // for the status bar

{"type":"alive"}                                  // every 4 s without other news: proves that the widget can be reached
{"type":"not here","host":"…","sessionId":"…"}    // in reply to reveal: this window does not show that session
{"type":"show"}                                   // open the list of sessions
{"type":"focused","process":1}                    // this window has the focus now
{"type":"dismissed","key":"…"}                     // the user dismissed the VS Code alert. Do not transfer it to another window
{"type":"clicked","host":"…","id":"…","sessionId":"…","title":"…"}  // Open, on the notification of a notify

// from standalone.js only
{"type":"local","host":"…"}                       // the name of this PC
{"type":"hold","hold":true}                       // keep the widget open for this PC's sessions

// from the local extension to the host extension only
{"type":"closed"}                                 // the widget connection ended
{"type":"connected"}                              // new widget connection: send open items and viewing again
```

Every window on one host sees the same files, so the widget must ignore a repeated `host` + `id`. Its replies go to every connected window, which passes on only those for its own host. Writing an answer twice must be harmless.

The widget listens on a random `127.0.0.1` port and writes `{"port":…,"token":"…"}` to `%LOCALAPPDATA%\agent-notifier\endpoint.json`, or on a Mac to `~/Library/Application Support/agent-notifier/endpoint.json`. The first line on a connection must be `{"type":"hello","token":"…"}`, within 5 seconds.

The two extensions call each other with VS Code commands. The host extension sends with `beekeeper.send(message)`, which returns whether the widget got it. It must register `beekeeper.host.receive(message)` for the replies.

### Queue and viewing

The widget keeps the queue: questions and permissions first, then finished sessions, oldest first. Each window reports what it shows, because only the focused window knows, and the widget combines the reports.

- The panel lists every live session once: the cards of the queue first, then the sessions without a card, waiting ones before busy ones before the rest. A session that waits is highlighted, also without a card, as when it asks something that no hook tells of.
- A finished card starts folded to its first line, in bold, among the other rows. A click on that line unfolds or folds it. Requests never fold.
- The icon counts sessions, not cards. The menu bar shows how many are in the queue and how many there are, as in `2/5`, or only the second number when the queue is empty. The Windows tray has room for the first alone.
- A finished session leaves the queue when it is viewed, opened or dismissed. If it finishes while viewed, it is not added.
- A question for a viewed session is hidden, and comes back if the user looks away before answering.
- A new result replaces the older one from the same session.
- Its card shows the session's name, the user's last message on one line, and the result. The name is the one that the agent gave the session, or else its first prompt. Claude runs `UserPromptSubmit` for turns it starts by itself too, with a prompt such as `<task-notification>…`. The hook skips those: they are not the user's words, and do not show that the user is at the terminal.

### Notifications

A request comes as a notification, and highlighted in the list. A click on the notification goes to the session, as Open on the card does. When the request is settled, its notification goes as well. A session that has finished, failed or was interrupted sends one too, which goes once the user has seen it. So does a session that has waited for 2 seconds without a request, as when it asks something that no hook tells of.

- Each session has one notification. A pending request takes priority over a later result. If the newest request is settled, the previous unanswered one gets its own alert again.
- A background window joining the widget does not change the destination. If the receiving window closes, still-pending alerts for reachable sessions move to the next window or the system. A dismissed alert stays dismissed.
- It has no Allow button, since the system cuts long texts short and nothing may be approved unseen.
- The list never opens by itself. If the user has turned notifications off, or not allowed them yet, or a Focus on the Mac silences them, only the icon tells of news.
- A notification comes while the list is open too, since the list may close before the user looks.
- **In VS Code:** unless `beekeeper.notifications` is set to `system`, the widget sends all of these to the window that had the focus last, and that window shows them. With no window connected, the system does.
  - It would be of no use to tell of a result in the window that shows its session. So the widget leaves that out also while another program is in front of the window. The sound still plays, and the card stays until the window has the focus again.
  - An extension can close only the notification of a progress. So it is one, at 0% and with a button that is called Open instead of Cancel, which is undocumented. Such a notification has no ×, so its text ends with a link to dismiss it, and never hides by itself. So a result closes after 10 seconds in a focused window, and a request once it is settled or seen.
  - VS Code drops line breaks. 40 ideographic spaces (U+3000) put the text on the line below the title at any width: at the end of a line they hang, and never start the next one. Other wide spaces and Unicode's line separators do not work. Checked in VS Code 1.151.1.
  - VS Code makes a link of `[text](command:…)` in it, and runs the command on a click. An agent can write that too, so the extension breaks such links up. It also leaves out `$(text)`, as an icon, unless something is between the two characters.
- **Mac:** see [below](#mac).
- **Windows:** the widget has no installer package, so it enters a name for its notifications under `HKCU\Software\Classes\AppUserModelId`, with the COM class that Windows calls on a click, as Microsoft's [toolkit](https://github.com/CommunityToolkit/WindowsCommunityToolkit) does. That works from the notification centre too, where the event of the notification itself may not.

### Status bar

Every VS Code window has one item in the status bar with the numbers of the menu bar icon. A click opens VS Code's own picker with every session once, under the headings Needs you, Finished, Working, Active and Idle. The widget sends each window the whole list whenever it changes, since a window by itself knows only the sessions of its own host. Picking one does the same as Open on a notification.

A picked session opens at the first of these that works:

1. Where it is: the VS Code window, terminal or tmux client that shows it.
2. In a new terminal attached to its tmux session. The widget asks the windows again with `attach` once all have said `not here`, so a session whose terminal is on another computer opens too.
3. Resumed, in the extension it came from if its folder is open, or else in a terminal with `claude --resume`, `codex resume` or `cursor-agent --resume`. Not while it is at work elsewhere: a second copy would get in its way. Then the window says so.
4. If no window of its computer is open, the widget asks one to open the last folder there, or the session's own, and goes on with 2 when the new window reports.

The widget keeps every session of the last day in `localStorage`, with its folder. One that is gone from the reports is listed as closed. That includes sessions which the user ended, and those of a host whose windows are all closed.

A session is active until 5 hours after its status last changed, and then idle. After 24 hours it is left out everywhere, also if it says that it is busy: one on a host had said so for 24 days. A host half before 0.15 does not send the time, so the widget counts from when it learned of the status.

- Remote sessions come from the host half in a VS Code window. New ones on a host without an open window are not in the list.
- Codex and Cursor keep no list of running sessions, so theirs appear with the first hook that runs.

### Size

The user resizes the panel by its left and right sides and by the edge away from the icon. The page does this with pointer capture, not with the system's own resizing, which could take the focus. It keeps the size in `localStorage`.

- The width is used as it is. The height is a limit, since a short card needs less. Long results grow and shrink with it.
- Dragging a card that is already short never lowers the limit, or the next long card would be cut for no visible reason.
- The side opposite the dragged one stays where it is until the panel hides. Next time it opens at the icon again.

The host extension reports the sessions that are on screen in its window, as far as VS Code tells. There can be several. It reports none unless `window.state` has `focused`. Apart from those, it reports as `shown` the ones that were on screen when the window last had the focus, since it still shows them behind another program. It ignores `active`, which turns false after a minute without input: watching a long run is still viewing, and after a break the result is still on screen.

- **Terminal:** the session in `window.activeTerminal`. VS Code keeps that set while the user types in a file, so typing in an editor or choosing another tab cancels it, until the user switches terminals, prompts the session or comes back to its terminal. VS Code does not tell of the last, but the access time of the terminal's tty does: Claude asks for clicks into the terminal as input, and output does not change that time. The click that leaves the terminal is input too, so it counts only a second after the editor was used. Linux keeps the time to within 8 seconds, so a quick return may go unnoticed. VS Code does not tell of a click into a preview, picture, settings or browser tab that is open already, so then the terminal still counts, nor whether its panel is open.
- **tmux:** its pane is the active one for that terminal's own client. With tmux's `focus-events` on, its client also tells whether the terminal has the keyboard focus, and that settles the question in place of the rule above. With it off, the `focused` flag is always set, so it counts only for a client that was seen without it. So the extension also looks half a second after its window lost the focus. tmux asks the terminal for this when a client attaches (tested with 3.4), so one that was attached before must attach again.
- **Tabs of Claude and Codex:** the one in front in each group of editors, so also beside the file that the user is in. A Claude tab counts when its title or truncated prefix identifies one session. A tab of Codex has the thread in its address, but not when it was opened for a new chat. Then it is the one prompted while the tab was in front. The same association identifies the original tab and editor group when opening a result.
- **Side bar** — VS Code does not report the visible chat. A prompt in this window since startup suggests a side bar until the user goes to a terminal. A click into an editor alone does not end this hint. Check inactive tabs too, including tabs restored behind a file. Only a new prompt after a tab has gone can suggest the same session in the side bar. A possible side bar quiets a completion, keeps the result unread and never hides a request or answers a hook.

Codex can launch its prompt hook after a switch to Terminal. For VS Code chats, use the start time of the current turn in the transcript when available. Ignore a different turn, a completed turn or a timestamp over a minute old. Opening or switching a terminal triggers a visibility check immediately. If another window delivers the result first, the widget checks the side bar hint once more after 750 ms, allowing one regular poll. A result that has been replaced, dismissed or superseded by a request cannot trigger this delayed alert.

The same terminal and tmux rules cover interactive Cursor Agent CLI. Outside VS Code, the Windows widget can also compare the foreground window title with local session names. Plain macOS terminals do not provide that signal here.

### Local and remote together

`host` tells machines apart. It must not change while programs run, so a Mac uses its `LocalHostName`, and keeps the first one in `~/.beekeeper/host-<id of the Mac>`: the usual host name changes with the network. WSL adds `(WSL)`, since it has the name of its PC. Several hosts may share one home folder, so each leaves the files of the others alone. In a local window the host half runs on the user's computer, inside the local extension and next to `standalone.js`. Both report the same items, and the widget ignores repeats.

### Standalone

`Beekeeper.exe` is the same program as the widget in the extension. Without `--on-demand` it runs on its own: it stays in the tray, writes the scripts built into it to `~/.beekeeper`, and offers to add the hooks. The extension and the hooks pass `--on-demand`, and that copy exits 15 seconds after nothing needs it. Only one widget runs at a time. **`extension-host/install.js`** adds the hooks for both.

### Windows tray icon

- The cards open above the icon and fold into it. Up to 0.7.1 they could also fold to a tab at the edge of the screen.
- While a taskbar that hides automatically is out of sight, Windows gives the icon's place just below the screen. The cards open where they would if it were showing, so it never covers them.
- Unless `beekeeper.showIcon` is on there is no icon, on a Mac neither. The list then opens at the edge of the primary monitor. The standalone widget always has its icon, since only the icon's menu can quit it.
- For an icon that is switched off or behind the ^ button it gives a wider place in the tray, not an error.
- Windows puts a new icon behind the ^ button. The widget sets `IsPromoted` on its own entry in `HKCU\Control Panel\NotifyIconSettings`, unless the user has chosen already.
- Read `ExecutablePath` of each entry there. Don't search with `reg query /s /f`: it also searches the pictures, and one of 13 MB kept it busy for over 90 minutes.

### Node.js

The hooks run `~/.beekeeper/hook` (`hook.cmd` on Windows). Each start of the host extension rewrites this launcher, because VS Code's own Node.js moves with every update, and Codex distrusts a hook whose command changes. Up to 0.7.0 the folder was `~/.agent-notifier`. Where that exists, its `hook.js` only loads the new one, and its launcher is rewritten too, so old settings, running sessions and hooks trusted in Codex keep working. Only adding the hooks again changes their command. The widget's own folder, `%LOCALAPPDATA%\agent-notifier`, keeps its name: an extension from before an update looks for the running widget there.

- **Linux:** VS Code's Node.js first, then one on `PATH`.
- **Windows:** one on `PATH` first, then `Code.exe` with `ELECTRON_RUN_AS_NODE`. A waiting hook would otherwise keep `Code.exe` in use during a VS Code update. The widget starts `standalone.js` the same way.
- **Mac:** as on Linux. Both launchers first go to their own folder, so that nothing in the agent's project is run by accident. The code runs on Node.js 14 and later, since an old one may come first on `PATH`.
- PowerShell cannot run a quoted path without `&`, so on Windows the path is quoted only if it has a space.

### Security

An answer can approve a shell command, so treat this channel as sensitive.

- Listen on `127.0.0.1` only, on a random port, or use a named pipe limited to the current user.
- Require a random token before accepting any message. Keep it in a file only the user can read.
- Keep only the first 200 characters of the user's last prompt. The file goes when the session ends, or a day or more after it was killed.
- Create `~/.beekeeper` with mode 0700. Write files atomically (temporary file, then rename).
- Render agent text as text, never as HTML. Results, plans and questions are Markdown: `marked` only splits them into tokens, and `markdown.js` makes the elements. HTML, comments and pictures show as they were written, and the address of a web link is shown. Commands and other requests stay exactly as they are.
- If the widget, extension or connection is missing, the hook exits at once with no output. Claude then asks in the terminal as usual.
- Never approve anything on a timer. Folding a card is not an answer.

## How Claude's hooks behave

Tested with Claude Code 2.1.355 to 2.1.357 on Linux, and the main cases again on Windows, on 2026-12-23.

| Question | Result |
|---|---|
| Can a hook answer a selection box? | Yes. `PermissionRequest` fires for `AskUserQuestion`, and its answer was accepted |
| Can the terminal still answer meanwhile? | Yes. Both show the question, and the first answer wins |
| Does this work for a normal permission prompt? | Yes, tested with a Bash command |
| Can a permission be denied? | Yes, on both systems. Claude sees the `message` |
| Does it fire in auto mode? | Yes for `AskUserQuestion` |
| And for a background agent? | **No.** Its prompt appears only after the hook has ended, as with Codex. The input has `agent_id`, and the card is held in the same way |
| Is the hook stopped when the terminal answers first? | **No.** It keeps running, so stale cards must be withdrawn by us |
| Is the hook stopped when the user presses Esc? | Yes, with SIGTERM |
| Can `PreToolUse` answer too? | Yes, single and multi-select. But the terminal shows no selection box while it waits, so **don't use it** |

**How to detect a terminal answer:** Claude keeps `~/.claude/sessions/<claude pid>.json`. During a prompt its `status` was `waiting`, with `waitingFor` set to `input needed` or `permission prompt`. It changed to `busy` within 0.1 s of the terminal answer. `PostToolUse` is slower: it arrives only after the command finishes. This file is undocumented. If it goes away, `Stop` and `UserPromptSubmit` still clear finished items.

The same file also holds `sessionId`, `cwd`, `entrypoint` (`cli` or `claude-vscode`), `name` and `tmux`.

### Shapes to use

Answer to a question. Return the whole original `tool_input` with `answers` added:

```json
{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{
  "behavior":"allow",
  "updatedInput":{"questions":["…unchanged…"],"answers":{"Which color?":"Green"}}}}}
```

- Each question has `question`, `header`, `options` (`label`, `description`) and `multiSelect`.
- Multi-select answers are the labels joined with `, `. That separator was tested only through `PreToolUse`.
- Permission: `"behavior":"allow"`, or `"behavior":"deny"` with `"message"`. To allow a plan (`ExitPlanMode`), return its `tool_input` as `updatedInput`, or Claude ignores the answer.
- `PermissionRequest` input has no `tool_use_id`, so make your own request id.
- `Stop` input includes `last_assistant_message`, which is the result text, and `background_tasks`. While that lists a `subagent` or `workflow`, Claude only pauses and goes on by itself, so there is no card. An API error or a usage limit brings `StopFailure` instead, and an interruption `Interrupt`, from Claude Code 2.1.335 on.
- The default timeout for command hooks is 600 seconds.

Source: [Claude Code hooks](https://code.claude.com/docs/en/hooks).

### Finding the right terminal

1. **tmux:** match `pane_pid` with the parents of Claude's process. Pane ids such as `%0` repeat when two tmux servers run. Then find a client in the same session group whose own parents include a VS Code `terminal.processId`, show that terminal, and select the window and pane. With no client attached, a window attaches a new terminal to the exact session, window and pane, preferring a window with the project open.
2. **Terminal in VS Code:** match the parents of Claude's process with `terminal.processId`. VS Code never answers for a restored terminal whose process is gone, so don't wait forever.
3. **Claude chat:** `claude-vscode.editor.open` with the session ID, in the window whose extension host started that Claude. The session opens where it already is: a tab, the side bar, or wherever that view was moved. The setting decides only if it is open nowhere. The last argument is `{ programmatic: 'honor-preferred-location' }`: the plain command always opens a tab, and also changes `claudeCode.preferredLocation` to match.
4. **Raising a VS Code window:** the widget does it, in about 10 ms. Each window's extension reports when it has focus, and the widget answers with the handle of the window in front. A window not focused yet is found by its folder in the title. The last resort, `raise.ps1`, runs `Code.exe --folder-uri <uri>` as `code <folder>` does. It takes 1 to 2 seconds, and Windows refuses it if the user clicks or types meanwhile.
5. **Plain terminal on the PC:** the widget climbs from the agent's process to the first parent with a window, picks the Windows Terminal tab by name, and raises it. This took 20 to 120 ms. The PowerShell script it replaced took a second.
6. **Windows focus rules:** only the process with the latest input may take or pass on the foreground, and a click on the page goes to WebView2's process. Sending an empty mouse event first solves this.
7. **Codex panel:** the link `vscode://openai.chatgpt/local/<session id>` shows the thread in the side panel. VS Code asks once whether to allow it. A thread that already has an editor tab is shown there, with `vscode.openWith` and the editor `chatgpt.conversationEditor`. Both are undocumented. Codex may run all threads in one process, `codex app-server --managed-daemon`, whose parent is the system. It tells nothing about their windows. So a terminal whose `codex` was started with the thread's id comes first, and otherwise one window opens the thread in the panel once no window has said that it has it. **Codex desktop app:** the widget opens `codex://threads/<session id>`. Not tested.

## Codex

Tested with Codex 0.180.0 on Linux, and with the Codex in the VS Code extension on Windows, on 2026-12-23.

- Hooks go in `~/.codex/hooks.json`. The user must trust each one with `/hooks`, and again after its command changes.
- **Codex shows its own prompt only after the `PermissionRequest` hook ends.** So the hook holds the request only until the user answers in the widget, dismisses the card, clicks Open, or looks at the session. Only a matching visible session counts as looking. A passive handoff can create an answer file only if none exists, so a concurrent decision takes priority. After looking, the card stays with only Open until the transcript grows.
- For the desktop app nothing is held, since we cannot tell when the user looks at it.
- `PermissionRequest` also fires when `approvals_reviewer` is `auto_review`. The hook reads that from the transcript and does nothing.
- Codex has no file of running sessions. The hook keeps `~/.beekeeper/agents/<session id>.json` with the pid of the Codex process.
- Codex 0.180 can run the threads of all its terminals in one process, `codex app-server --managed-daemon`, which belongs to no terminal and also runs the hooks. The pid is then that of the Codex in the terminal, or no thread would ever count as on screen. The hook finds it when the user sends a prompt: it is the one whose terminal was read just then, by the access time of its tty. If several were, as after a quick change of terminals, these hints decide, in this order: not in a tmux pane out of sight, the one known already, started with `codex resume <id>`, in the same folder, without a thread so far, read last. The folder is only a hint, since Codex tells the one it works in at the moment. This follows `/new` and `/resume` too.
- The first line of the transcript says who started the thread. Threads from `codex exec`, other programs and subagents are ignored.
- Codex asks multiple-choice questions with two tools, and has no event of its own for them, but `PreToolUse` fires for both (seen in its source, `apply_pre_tool_use` in `registry.rs`). `request_user_input` waits for the answer, and `PostToolUse` tells of it. `request_user_input_async` returns at once, the turn usually ends soon after, and the answer is the next prompt. A hook cannot answer either, so the card only leads there.
- Its [documentation](https://developers.openai.com/codex/hooks) names no hook for a turn that fails, as at a usage limit.

- For tests, turn your own trusted hooks off with `-c hooks.state={...enabled=false}`. Codex waits for every matching hook, so a real card would hold up the test.

## Cursor CLI

Tested with version 2026.12.15 on Linux, interactive mode only, with hooks in the project's `.cursor/hooks.json`. They ran only once the folder was a Git repository.

- `afterAgentResponse` brings the text and `stop` ends the turn. They start 4 ms apart, so `stop` waits for the text.
- `beforeShellExecution` runs for every command and holds it up, whether or not Cursor would ask. So there are no permission cards.
- The CLI names a chat after its first prompt, in `~/.cursor/chats/<hash>/<session id>/meta.json`. In a test that took 1.6 s, so `stop` waits up to 2 s for it.
- The Cursor editor runs the same hooks. The hook ignores it by looking for the CLI among its parent processes.

## Status

Tested on 2026-12-23 with real sessions unless noted:

| Case | Windows | Linux over Remote-SSH |
|---|---|---|
| Question answered in the widget | Yes | Yes, in tmux |
| Permission denied | Yes | Yes, hook only |
| Terminal answers first | Yes, card gone in 0.24 s | No |
| No card for a session on screen | Plain window | tmux in a VS Code terminal |
| Open the session | PowerShell window, Windows Terminal tab, VS Code terminal | tmux pane, attached or not |
| Hook starts the widget with no VS Code open | Yes | Not possible |

Still open:

- Codex in the desktop app, and a Codex card answered with a real click.
- Clicking the tray icon and its Quit item, 125% and 150% scaling, and changing the monitor setup.
- Claude's VS Code chat tab: answering it, viewing it and opening it.
- Free-text answers ("Type something else"). The format is not documented, and the widget never takes keyboard focus.
- Permission prompts in parallel: one answered in the terminal clears its card only when the session stops waiting. And when the session stops waiting, the card of a background agent goes too, although its prompt then appears in the terminal.
- Mac: see [below](#mac).

For tests over SSH, close VS Code windows normally. A killed window leaves its extension host running on the server for hours.

## Mac

Tested on 2026-12-23 with macOS 27.3 on Apple silicon, three displays and VS Code 1.151.1. Unless noted, the sessions were made up, but the hook, reporter, widget and packaged extension were real.

How it differs from Windows:

- macOS sends notifications (`UNUserNotificationCenter`) only for an app bundle and ends a bare program that asks, so the widget is packed as `Beekeeper.app`, signed ad hoc. Its bundle identifier is in `Info.plist`. The identifier in `tauri.conf.json` names the data folder and must stay.
- A Focus silences the notifications unless the user adds Beekeeper to its allowed apps, and each Focus has a list of its own. The widget cannot do that for the user. A time-sensitive notification may pass a Focus, but the entitlement for it, `com.apple.developer.usernotifications.time-sensitive`, needs a [paid developer membership](https://developer.apple.com/help/account/reference/supported-capabilities-macos/): macOS ends an app that has it and is signed ad hoc. The list to choose from has Beekeeper even though the app is in the extension's folder, so it needs no copy in `~/Applications`.
- Cards hang from the menu bar icon, on the screen in use. On Windows they open on the primary monitor.
- The icon is a template image, which macOS recolours to suit the menu bar, and the numbers are its title. While an agent waits, the bees are cut out of a solid tile. The Windows tray and the Marketplace show the same bees, white on a dark tile, and the tray has the count on them.
- The widget is an accessory app: no Dock icon. This must be set before the app launches. Set in Tauri's `setup`, it came after the window was made, and cards did not show over full-screen apps.
- Starting it, showing a card and clicking a card all leave the focus where it is. For the click that takes `_setPreventsActivation:`, an undocumented call, since only an `NSPanel` can do it officially and Tauri makes none. Should it go away, a click takes the focus.
- `acceptFirstMouse` is set, or the first click on a card would only select the window.
- WebKit tells a page about the pointer only while its window has the focus. So the page asks the widget where the pointer is and how long ago the last click was, ten times a second while cards show. It sets a `hover` class, and folds after a click elsewhere, as a menu does. For the first second it stays, so that a double click on a notification does not close it.
- The sound is made with Web Audio. Close the `AudioContext` afterwards: an open one keeps a Mac from sleeping.
- Raising a VS Code window runs its own `code --folder-uri <uri>`. For a session in Terminal the widget selects the tab with its tty, for which macOS asks once. In other terminals it brings the app forward.

Checked with a real Claude Code 2.1.357 session and a real mouse: its finished card, denying a command, and answering a question.

Checked with a real mouse: the icon opens and closes the list, one click on Allow reaches the hook and leaves the focus alone, a card stays while pointed at, and Quit. Checked through the accessibility interface: deny, a question's answer, and Open for a VS Code terminal and for Terminal. Also: a card goes away when the terminal answers first, hides while its VS Code terminal is on screen, and shows over a full-screen app.

Checked on 2026-12-26 with made-up cards in 0.12.0, which sent a notification for a result too: a result and a request reach Notification Center, and each leaves it once answered or looked at. Only the program that sent them can list them: another with the same bundle identifier sees none.

Checked on the same day with a made-up result, in the log of macOS: the Work Focus silenced it, and let it through as a banner once Beekeeper was among its allowed apps.

Still open:

- A real click on a notification, and whether it takes the focus.
- Allowing a real agent's command, real Codex and Cursor sessions, and monitors with different scales side by side.
- Resizing the panel. The pointer may keep its usual shape at the edges, since the window never has the focus.
- Hiding cards for a plain terminal on screen, which needs a permission from the user. Picking the window in terminals other than Terminal, and tmux outside VS Code.
- Running without VS Code: the question about adding hooks and **Start at login** are Windows-only.
- Macs with Intel, and a signed build.
- A Codex program with a space in its path is not recognised, because `ps` separates the path from its arguments with a space too.

## Set up a Mac

- Git, Node.js and VS Code.
- Rust from [rustup.rs](https://rustup.rs) or Homebrew.
- Xcode or its command line tools (`xcode-select --install`).

## Set up Windows

- Git, Node.js and VS Code with Remote-SSH.
- Rust from [rustup.rs](https://rustup.rs), with the default MSVC toolchain.
- Visual Studio Build Tools, "Desktop development with C++".
- WebView2 runtime. Check that it is installed.

[Tauri's prerequisites page](https://v2.tauri.app/start/prerequisites/) is the reference. On 2026-12-23 the latest stable `tauri` crate was 2.13.1. Tauri was picked for size: one published test put a minimal app at about 3 MB, against 85 MB for Electron.

## Later: other agents and systems

- **Other agents:** see [AGENTS.md](AGENTS.md).
- **Linux:** GNOME has no built-in tray, and window placement on Wayland is untested.

## Projects to learn from

- [Coucou](https://github.com/Louis-CFM/coucou) (MIT): the closest widget. Its Windows app is also Tauri, in `windows/`. Its name, mascot and sounds are not MIT.
- [AgentBar for Windows](https://github.com/michalstrnadel/AgentBar-Windows) (MIT): request and answer files, tray icon.
- [CodeIsland](https://github.com/wxtsky/CodeIsland) (MIT): SSH hosts and tmux jumps, Mac only.
- [SessionDeck](https://github.com/len5ky/sessiondeck): two extensions across SSH. Its licence is not open source, so its code was not used.
