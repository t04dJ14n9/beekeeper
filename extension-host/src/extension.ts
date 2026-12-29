// Runs on the machine that holds the workspace: the SSH host, or the PC for a local window.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import * as vscode from 'vscode';
import type { Resumable, ToHost } from '../../messages';
import * as core from './core';
import type { Session } from './core';
import { CodexViews } from './codexViews';
import { addAllHooks, hookFiles, writeScripts } from './install';

const run = promisify(execFile);
const parents = new Map<number, Promise<number[]>>(); // process -> itself and its parents, which never change
const ttys = new Map<number, Promise<string>>(); // shell -> the device of its terminal, which never changes either
const newChats = new WeakMap<vscode.Tab, string>(); // tab of Codex that was opened without a thread -> the one started in it. Its address never tells
const tellFocus = new Set<number>(); // tmux clients seen without the focus. The others may always claim to have it

let reporter: core.Reporter;
let codexViews: CodexViews | undefined;
let blurredAt = 0;
let editorUsedAt = 0;
let terminalUsedAt = 0;
let shown: string[] = []; // on screen here when this window last had the focus. Behind another program it still shows them
let viewing: string | undefined; // what was last reported

export function activate(context: vscode.ExtensionContext): void {
  reporter = new core.Reporter(async (message) => {
    try {
      return await vscode.commands.executeCommand<boolean>('beekeeper.send', message);
    } catch {
      return false; // the local extension is not installed or not ready
    }
  });
  writeScripts();
  if (context.logUri) codexViews = new CodexViews(context.logUri.fsPath);

  const timer = setInterval(update, 500);
  const inEditor = (event: vscode.TextEditorSelectionChangeEvent) => {
    if (event.kind !== vscode.TextEditorSelectionChangeKind.Command) editorUsedAt = Date.now();
  };
  // Choosing another tab moves no text cursor. These events also come when only a title changes.
  const { tabGroups } = vscode.window;
  let tab = tabGroups.activeTabGroup.activeTab;
  const inTabs = () => {
    if (tabGroups.activeTabGroup.activeTab !== tab) editorUsedAt = Date.now();
    tab = tabGroups.activeTabGroup.activeTab;
  };
  context.subscriptions.push(
    { dispose: () => clearInterval(timer) },
    vscode.commands.registerCommand('beekeeper.host.receive', receive),
    vscode.commands.registerCommand('beekeeper.installHooks', installHooks),
    vscode.commands.registerCommand('beekeeper.host.version', () => context.extension.packageJSON.version),
    vscode.window.onDidChangeTextEditorSelection(inEditor),
    tabGroups.onDidChangeTabs(inTabs),
    tabGroups.onDidChangeTabGroups(inTabs),
    vscode.window.onDidChangeActiveTerminal(() => (terminalUsedAt = Date.now())),
    vscode.window.onDidOpenTerminal(() => (terminalUsedAt = Date.now())),
    // No terminal of this window has the focus now, so this is when tmux clients show that they can tell.
    vscode.window.onDidChangeWindowState(({ focused }) => {
      if (!focused) {
        blurredAt = Date.now();
        setTimeout(tmuxClients, 500);
      }
    }),
  );
}

export function deactivate(): void {
  reporter?.close();
}

async function update(): Promise<void> {
  await reporter.tick();
  const { focused } = vscode.window.state;
  const { ids, sidebar } = await sessionsOnScreen();
  // tmux may tell of the lost focus before VS Code does, so `found` counts only if the window kept it all along.
  const keptFocus = focused && vscode.window.state.focused;
  const onScreen = keptFocus ? (shown = ids) : [];
  // Only suppress the in-window result popup. A possible side bar must not mark a result read
  // or silence a request, and it must not persist as a confirmed view behind another window.
  const display = keptFocus && sidebar ? [...shown, sidebar] : shown;
  await letCodexAsk(onScreen);
  for (const id of onScreen) core.removeFinished(id);
  const now = JSON.stringify([onScreen, display]);
  if (now === viewing) return;
  if (await reporter.send({ type: 'viewing', host: core.HOST, sessionId: onScreen[0] ?? null, sessionIds: onScreen, shown: display })) viewing = now;
}

/** The Codex panel may show any of its threads, so being in its window is enough to stop holding their prompts. */
async function letCodexAsk(onScreen: string[]): Promise<void> {
  if (!vscode.window.state.focused) return;
  const here = [...onScreen, ...(await chatsHere(core.readSessions())).filter((s) => s.app === 'vscode').map((s) => s.sessionId)];
  core.letCodexAsk((item) => here.includes(item.sessionId));
}

function receive(message: ToHost): Promise<unknown> | undefined {
  if (message.type === 'connected') viewing = undefined;
  reporter.receive(message);
  if (message.type === 'reveal' && message.host === core.HOST) {
    const { host, sessionId, attach, session } = message;
    return reveal(sessionId, attach, session).then((found) => found || reporter.send({ type: 'not here', host, sessionId }));
  }
}

/** The sessions in the panels and tabs that Claude and Codex have in this window, the one prompted last first. */
async function chatsHere(sessions: Session[]): Promise<Session[]> {
  const chats: Session[] = [];
  for (const s of sessions) if ((s.entrypoint === 'claude-vscode' || s.app === 'vscode') && (await parentsOf(s.pid)).includes(process.pid)) chats.push(s);
  return chats.sort((a, b) => core.promptedAt(b.sessionId) - core.promptedAt(a.sessionId));
}

/** The sessions that the user can see in this window, as far as VS Code tells. */
async function sessionsOnScreen(): Promise<{ ids: string[]; sidebar?: string }> {
  if (!vscode.window.state.focused) return { ids: [] };
  const sessions = core.readSessions();
  const chats = await chatsHere(sessions);
  const { all, activeTabGroup } = vscode.window.tabGroups;
  const found = new Set<string | undefined>();

  // Editors side by side show a tab each.
  for (const { activeTab } of all) {
    const input = activeTab?.input;
    if (input instanceof vscode.TabInputWebview && /claude/i.test(input.viewType)) {
      const claude = chats.filter((s) => s.entrypoint);
      const title = activeTab!.label.replace(/(…|\.\.\.)$/, '');
      found.add((claude.find(({ name }) => title && name?.startsWith(title)) ?? claude[0])?.sessionId);
    }
    if (input instanceof vscode.TabInputCustom && input.uri.scheme === 'openai-codex') {
      found.add(sessions.find((s) => input.uri.path === `/local/${s.sessionId}`)?.sessionId ?? newChats.get(activeTab!));
    }
  }

  const terminal = vscode.window.activeTerminal;
  const { session, client, shell } = terminal ? await sessionIn(terminal, sessions) : {};
  const input = shell ? await inputAt(shell) : 0;
  if (session) {
    // VS Code keeps a terminal "active" while the user types in a file. Prompting the session proves otherwise.
    const usedAt = Math.max(terminalUsedAt, core.promptedAt(session.sessionId));
    // So does input that came later, with a second to spare: the click that leaves a terminal is input to it too.
    const used = usedAt >= editorUsedAt || input >= editorUsedAt + 1000 || activeTabGroup.activeTab?.input instanceof vscode.TabInputTerminal;
    if (client && tellFocus.has(client.pid) ? client.focused : used) found.add(session.sessionId);
  }

  // VS Code does not tell what the side bar shows, but the user has just prompted this one and gone nowhere else.
  const [chat] = chats;
  const prompted = chat ? core.promptedAt(chat.sessionId) : 0;
  let sidebar: string | undefined;
  if (chat && prompted > Math.max(editorUsedAt, terminalUsedAt, input)) {
    found.add(chat.sessionId);
    const { activeTab } = activeTabGroup;
    const isNew = activeTab?.input instanceof vscode.TabInputCustom && activeTab.input.uri.scheme === 'openai-codex' && !activeTab.input.uri.path.startsWith('/local/');
    if (isNew && chat.app === 'vscode' && !newChats.has(activeTab)) newChats.set(activeTab, chat.sessionId);
  } else if (
    chat?.app === 'vscode' && chat.agent === 'codex' && !found.size &&
    prompted > Math.max(blurredAt, terminalUsedAt, input) && Date.now() - prompted < 60_000
  ) {
    // A click back into the side bar produces no event. A Codex tab (even a hidden one)
    // could account for the subscription, so only use it when this window has no such tab.
    const hasTab = all.some((g) => g.tabs.some(({ input }) => input instanceof vscode.TabInputCustom && input.uri.scheme === 'openai-codex'));
    if (!hasTab && codexViews?.only() === chat.sessionId) sidebar = chat.sessionId;
  }
  found.delete(undefined);
  return { ids: [...found] as string[], sidebar };
}

/** VS Code never answers for a restored terminal whose process is gone. */
const shellOf = (terminal: vscode.Terminal) => Promise.race([terminal.processId, new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 1000))]);

async function sessionIn(terminal: vscode.Terminal, sessions: Session[]): Promise<{ session?: Session; client?: TmuxClient; shell?: number }> {
  const shell = await shellOf(terminal);
  if (!shell) return {};
  const client = (await tmuxClients()).find((c) => c.parents.includes(shell));
  const root = client ? client.panePid : shell;
  const found: Session[] = [];
  for (const session of sessions) if ((await parentsOf(session.pid)).includes(root)) found.push(session);
  return { session: found.sort((a, b) => b.updatedAt - a.updatedAt)[0], client, shell }; // one may be suspended behind another
}

/** When a program in this shell's terminal last read input. Claude, Codex and tmux ask for clicks into the terminal too. */
async function inputAt(shell: number): Promise<number> {
  if (process.platform === 'win32') return 0;
  if (!ttys.has(shell)) ttys.set(shell, run('ps', ['-o', 'tty=', '-p', String(shell)]).then(({ stdout }) => path.join('/dev', stdout.trim()), () => ''));
  return fs.statSync(await ttys.get(shell)!, { throwIfNoEntry: false })?.atimeMs ?? 0;
}

/** False if this window does not show the session. */
async function reveal(sessionId: string, attach = false, closed?: Resumable): Promise<boolean> {
  const session = core.readSessions().find((s) => s.sessionId === sessionId);
  if (!session) return attach && !!closed && resume(sessionId, closed);
  // Its terminal or window is out of reach. While it works, a second copy would get in its way.
  const again = async () => attach && !['busy', 'waiting'].includes(session.status) && resume(sessionId, session);
  const codexTerminal = session.agent === 'codex' ? await codexIn(sessionId) : undefined;
  const chain = await parentsOf(codexTerminal ?? session.pid);

  if (session.entrypoint === 'claude-vscode') return chain.includes(process.pid) ? showChat(sessionId) : again();
  /** Codex may run all threads in one process of its own, which tells nothing about their windows. */
  const showThreadAnywhere = async () => attach && hasCodex() && (!(await mine(sessionId, session.cwd)) || showThread(sessionId));
  if (session.app === 'vscode' && !codexTerminal) {
    for (const { input, group } of vscode.window.tabGroups.all.flatMap(({ tabs }) => tabs)) {
      if (!(input instanceof vscode.TabInputCustom) || input.uri.scheme !== 'openai-codex' || input.uri.path !== `/local/${sessionId}`) continue;
      await focusWindow();
      await vscode.commands.executeCommand('vscode.openWith', input.uri, 'chatgpt.conversationEditor', group.viewColumn);
      return true;
    }
    return chain.includes(process.pid) ? showThread(sessionId) : showThreadAnywhere();
  }
  if (session.app === 'desktop') return true; // the widget opens it
  const terminals = vscode.window.terminals.map((terminal) => ({ terminal, shell: shellOf(terminal) }));
  const show = async (shells: number[]) => {
    // Take the first match: a restored terminal may never tell its process.
    const matches = terminals.map(async ({ terminal, shell }) => {
      const pid = await shell;
      return pid && shells.includes(pid) ? terminal : Promise.reject();
    });
    const terminal = await Promise.any(matches).catch(() => undefined);
    if (!terminal) return false;
    await focusWindow();
    terminal.show();
    return true;
  };
  const places = (await tmux('list-panes', '-a', '-F', '#{pane_pid} #{pane_id} #{window_id} #{session_name}'))
    .filter(([pid]) => chain.includes(Number(pid)));
  if (!places.length) return (await show(chain)) || (session.agent === 'codex' && (await showThreadAnywhere())) || again();

  // Use a client that already shows this session's group. Never take over one that shows something else.
  const [, pane, window, name] = places[0];
  const clients = (await tmuxClients()).filter((c) => places.some((place) => place[3] === c.session));
  for (const client of clients) {
    if (!(await show(client.parents))) continue;
    await tmux('select-window', '-t', `=${client.session}:${window}`);
    await tmux('select-pane', '-t', pane);
    return true;
  }
  // No client, or only ones elsewhere: one window attaches a new terminal.
  if (clients.length && !attach) return false; // another window may have it
  if (!(await mine(sessionId, session.cwd))) return true; // another window does it
  await focusWindow();
  const terminal = vscode.window.createTerminal({ name, shellPath: 'tmux', shellArgs: ['attach', '-t', `=${name}:${window}`] });
  terminal.show();
  return true;
}

const hasProject = (cwd: string) => !!vscode.workspace.workspaceFolders?.some(({ uri }) => !path.relative(uri.fsPath, cwd).startsWith('..'));

/** Only one window opens what none has, if possible one that has the project open. */
async function mine(sessionId: string, cwd: string): Promise<boolean> {
  if (!hasProject(cwd)) await new Promise((resolve) => setTimeout(resolve, 500));
  return claim(sessionId);
}

/** Opens a session of Claude in its VS Code extension. */
async function showChat(sessionId: string): Promise<boolean> {
  await focusWindow();
  // The last argument, undocumented, keeps to the user's side bar or tab setting. Without it, the command changes that setting.
  const options = { programmatic: 'honor-preferred-location' };
  await vscode.commands.executeCommand('claude-vscode.editor.open', sessionId, undefined, undefined, undefined, undefined, options);
  return true;
}

const hasCodex = () => !!vscode.extensions.getExtension('openai.chatgpt');

/** Opens a thread of Codex in its VS Code extension. */
async function showThread(sessionId: string): Promise<boolean> {
  await focusWindow();
  // VS Code hands a link to its active window, so wait until that is this one.
  for (let i = 0; i < 40 && !vscode.window.state.focused; i++) await new Promise((resolve) => setTimeout(resolve, 50));
  // Undocumented: the path the Codex extension gives a thread, both in its tabs and in links to its side panel.
  await vscode.env.openExternal(vscode.Uri.from({ scheme: vscode.env.uriScheme, authority: 'openai.chatgpt', path: `/local/${sessionId}` }));
  return true;
}

/** Continues a session whose window is closed or out of reach, where it was: in the extension of its agent or in a terminal. */
async function resume(sessionId: string, { cwd, agent, app, entrypoint }: Resumable): Promise<boolean> {
  if (!cwd || !fs.existsSync(cwd) || !/^[\w-]+$/.test(sessionId)) return false; // the id goes into a command
  if (!(await mine(sessionId, cwd))) return true; // another window does it
  if (app === 'vscode' && hasCodex()) return showThread(sessionId);
  // The extension finds only the sessions of the folder that is open.
  if (entrypoint === 'claude-vscode' && hasProject(cwd) && vscode.extensions.getExtension('anthropic.claude-code')) return showChat(sessionId);
  await focusWindow();
  const terminal = vscode.window.createTerminal({ cwd });
  terminal.show();
  terminal.sendText({ codex: `codex resume ${sessionId}`, cursor: `cursor-agent --resume ${sessionId}`, claude: `claude --resume ${sessionId}` }[agent ?? 'claude']);
  return true;
}

/** The Codex in a terminal that was started with this thread, as by `codex resume <id>`. */
async function codexIn(sessionId: string): Promise<number | undefined> {
  if (process.platform === 'win32') return undefined;
  const { stdout } = await run('ps', ['-eo', 'pid=,args='], { maxBuffer: 1 << 24 });
  const line = stdout.split('\n').find((l) => /^\s*\d+ (\S*\/)?codex /.test(l) && l.includes(sessionId));
  const pid = line ? parseInt(line, 10) : undefined;
  return core.readSessions().some((s) => s.pid === pid && s.sessionId !== sessionId) ? undefined : pid; // it shows another one by now
}

/** Lets only one window act on a click. */
function claim(sessionId: string): boolean {
  const file = path.join(core.BASE, `claim-${path.basename(sessionId)}`);
  try {
    fs.writeFileSync(file, '', { flag: 'wx' });
  } catch {
    return false;
  }
  setTimeout(() => fs.rmSync(file, { force: true }), 3000);
  return true;
}

const focusWindow = () => vscode.commands.executeCommand('beekeeper.focusWindow').then(undefined, () => {});

/** Each output line, split at spaces. The last field may contain spaces, as session names can. */
async function tmux(command: string, ...args: string[]): Promise<string[][]> {
  if (process.platform === 'win32') return [];
  try {
    const { stdout } = await run('tmux', [command, ...args]);
    const count = args.at(-1)!.split(' ').length;
    return stdout.trim().split('\n').filter(Boolean).map((line) => {
      const fields = line.split(' ');
      return [...fields.slice(0, count - 1), fields.slice(count - 1).join(' ')];
    });
  } catch {
    return []; // no tmux, or no server
  }
}

interface TmuxClient { pid: number; panePid: number; focused: boolean; session: string; parents: number[] }

async function tmuxClients(): Promise<TmuxClient[]> {
  const clients = await tmux('list-clients', '-F', '#{client_pid} #{pane_pid} #{client_flags} #{client_session}');
  return Promise.all(clients.map(async ([id, panePid, flags, session]) => {
    const pid = Number(id);
    const focused = flags.split(',').includes('focused');
    if (!focused) tellFocus.add(pid);
    return { pid, panePid: Number(panePid), focused, session, parents: await parentsOf(pid) };
  }));
}

async function parentsOf(pid: number): Promise<number[]> {
  if (!parents.has(pid)) parents.set(pid, core.processes().then((table) => core.climb(pid, table)));
  return parents.get(pid)!;
}

async function installHooks(): Promise<void> {
  const answer = await vscode.window.showInformationMessage(
    `Add Beekeeper's hooks to ${hookFiles().map(([file]) => file).join(' and ')} on ${core.HOST}?`,
    { modal: true, detail: 'Your other hooks stay, and a backup is saved next to each file. If a tool such as chezmoi manages these files, add the hooks there instead.' },
    'Add Hooks',
  );
  if (!answer) return;
  vscode.window.showInformationMessage(addAllHooks());
}
