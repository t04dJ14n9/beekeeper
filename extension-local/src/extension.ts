// Runs on the user's own computer, in every VS Code window, local or remote. All windows share one widget.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import * as vscode from 'vscode';

import type { FromWidget, ListedSession, ToHost, ToWidget } from '../../messages';

interface SessionItem extends vscode.QuickPickItem { session?: ListedSession } // none: a heading

interface HostHalf { activate(context: vscode.ExtensionContext): void; deactivate(): void }

const MAC = process.platform === 'darwin';
const APP_SUPPORT = path.join(os.homedir(), 'Library', 'Application Support'); // on a Mac
const ENDPOINT = path.join(MAC ? APP_SUPPORT : process.env.LOCALAPPDATA!, 'agent-notifier', 'endpoint.json');
const HOST = 't04dj14n9.beekeeper-host';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const NEW_LINE = '\u3000'.repeat(40); // VS Code drops line breaks, but these wide spaces fill the rest of a line and never start the next
const notifications = new Map<string, () => void>(); // session -> closes its notification in this window

let version: string;
let statusBar: vscode.StatusBarItem;
let sessions: ListedSession[] = []; // of all windows and computers, from the widget
let picker: vscode.QuickPick<SessionItem> | undefined; // while it is open
let hostName: string | undefined; // of the computer this window's agents run on
let widgetPath: string;
let hostPackage: string;
let localHost: HostHalf | undefined; // the host half, in a local window
let raiseScript: string;
let userData: string[]; // --user-data-dir of this VS Code, if it is not the usual one
let socket: net.Socket | undefined; // set while connected
let handle: number | undefined; // this window's, from the widget
let connecting: Promise<boolean> | undefined; // the attempt in progress, if any
let stopped = false; // the user quit the widget, or this window is closing

export function activate(context: vscode.ExtensionContext): void {
  // VS Code finds its running copy by the exact spelling of this folder, so restore the drive's capital letter.
  const folder = context.globalStorageUri.fsPath.split(/[\\/]User[\\/]/)[0].replace(/^[a-z]:/, (drive) => drive.toUpperCase());
  const usual = path.join(MAC ? APP_SUPPORT : process.env.APPDATA!, path.basename(folder));
  userData = folder.toLowerCase() === usual.toLowerCase() ? [] : ['--user-data-dir', folder];
  raiseScript = context.asAbsolutePath('raise.ps1');
  version = context.extension.packageJSON.version;
  hostPackage = context.asAbsolutePath('bin/beekeeper-host.vsix');
  widgetPath = context.asAbsolutePath(MAC ? 'bin/Beekeeper.app/Contents/MacOS/agent-notifier-widget' : 'bin/agent-notifier-widget.exe');
  statusBar = vscode.window.createStatusBarItem('beekeeper.sessions', vscode.StatusBarAlignment.Left);
  statusBar.name = 'Beekeeper: Agent Sessions'; // in the menu that hides it
  statusBar.command = 'beekeeper.sessions';
  statusBar.show();
  showSessions([]);
  context.subscriptions.push(
    statusBar,
    vscode.commands.registerCommand('beekeeper.sessions', pickSession),
    vscode.commands.registerCommand('beekeeper.dismiss', (key: string) => {
      if (!notifications.has(key)) return;
      notifications.get(key)!();
      write({ type: 'dismissed', key });
    }),
    // Called by the host extension. False means the widget did not get the message.
    vscode.commands.registerCommand('beekeeper.send', async (message: ToWidget) => {
      if ('host' in message) hostName = message.host;
      return (await connected()) && write(message);
    }),
    vscode.commands.registerCommand('beekeeper.start', async () => {
      stopped = false;
      if (await connected()) write({ type: 'show' });
    }),
    vscode.commands.registerCommand('beekeeper.focusWindow', focusWindow),
    vscode.commands.registerCommand('beekeeper.addHooks', addHooks),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('beekeeper')) sendConfig();
    }),
  );
  context.subscriptions.push(vscode.window.onDidChangeWindowState(reportFocus));
  tellHooks().catch(() => {}).finally(connected); // the path changes with each version
  // In an SSH window the host half runs only on the host, but the hooks on this computer need their scripts too.
  if (vscode.env.remoteName) (require(context.asAbsolutePath('bin/install.js')) as { writeScripts(): void }).writeScripts();
  startHost(context).catch((error) => console.error('Beekeeper:', error));
}

/** The half that runs next to the agents: inside this extension in a local window, on its own on a remote host. */
async function startHost(context: vscode.ExtensionContext): Promise<void> {
  if (!vscode.env.remoteName) {
    if (vscode.extensions.getExtension(HOST)) { // a separate extension here too, up to 0.5.1
      return vscode.commands.executeCommand('workbench.extensions.uninstallExtension', HOST);
    }
    const half: HostHalf = require(context.asAbsolutePath('bin/extension.js'));
    localHost = half;
    return half.activate(context);
  }
  const running = await hostVersion(20);
  if (!running) return offerSetup(context.globalState);
  if (running !== version) {
    await installHost();
    const reload = 'Reload Window';
    const answer = await vscode.window.showInformationMessage('Beekeeper was updated on this host. Reload the window to use it.', reload);
    if (answer === reload) vscode.commands.executeCommand('workbench.action.reloadWindow');
  }
}

async function offerSetup(state: vscode.Memento): Promise<void> {
  if (vscode.env.remoteName !== 'ssh-remote') return;
  const host = vscode.workspace.workspaceFolders?.[0].uri.authority; // unknown in an empty window
  const declined = state.get<string[]>('declinedHosts', []);
  if (host && declined.includes(host)) return;
  const answer = await vscode.window.showInformationMessage(
    'Set up Beekeeper on this SSH host? It installs its host part there, then asks before adding its hooks.',
    'Set Up', ...(host ? ['Not on This Host'] : []),
  );
  if (host && answer === 'Not on This Host') state.update('declinedHosts', [...declined, host]);
  if (answer === 'Set Up') await addHooks();
}

async function addHooks(): Promise<void> {
  try {
    if (!(await hostVersion(1))) {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Installing Beekeeper on this host' }, async () => {
        await installHost();
        if (!(await hostVersion(30))) throw new Error('it did not start. Reload the window, then run "Beekeeper: Install Hooks on This Machine".');
      });
    }
    await vscode.commands.executeCommand('beekeeper.installHooks');
  } catch (error) {
    vscode.window.showErrorMessage(`Beekeeper could not finish the setup: ${(error as Error).message}`);
  }
}

/** VS Code puts it on the remote side of this window, where its `extensionKind` belongs. */
async function installHost(): Promise<void> {
  const copy = await copyToHost();
  const install = vscode.commands.executeCommand('workbench.extensions.installExtension', copy ?? vscode.Uri.file(hostPackage));
  // Without a copy there it can fail or hang: the server reads the package through a client, and may pick one on another computer.
  const tooLong = sleep(60_000).then(() => { throw new Error('VS Code did not install it within a minute. Restart the server with "Remote-SSH: Kill VS Code Server on Host...", then try again.'); });
  try {
    await Promise.race([install, tooLong]);
  } finally {
    if (copy) vscode.workspace.fs.delete(copy).then(undefined, () => {});
  }
}

/** Undefined where that is not possible, as in an empty window. */
async function copyToHost(): Promise<vscode.Uri | undefined> {
  const folder = vscode.workspace.workspaceFolders?.find(({ uri }) => uri.scheme === 'vscode-remote')?.uri;
  if (!folder) return undefined;
  const copy = folder.with({ path: `/tmp/beekeeper-host-${randomUUID()}.vsix` }); // nobody else there can guess the name
  try {
    await vscode.workspace.fs.writeFile(copy, await readFile(hostPackage));
    return copy;
  } catch {
    return undefined;
  }
}

/** The version of the host half in this window, after giving it some seconds to start. */
async function hostVersion(seconds: number): Promise<string | undefined> {
  for (const end = Date.now() + seconds * 1000; Date.now() < end;) {
    const commands = await vscode.commands.getCommands(true);
    if (commands.includes('beekeeper.host.version')) return vscode.commands.executeCommand('beekeeper.host.version');
    if (commands.includes('beekeeper.installHooks')) return 'up to 0.5.1';
    await sleep(1000);
  }
  return undefined;
}

/** Only the widget can see window handles. This window is in front now, so its handle is the front one. */
function reportFocus(): void {
  if (vscode.window.state.focused) write({ type: 'focused', process: process.ppid });
}

/** Brings this window in front of other programs. */
function focusWindow(): void {
  if (!write({ type: 'raise', process: process.ppid, handle, name: vscode.workspace.name })) raiseSlowly();
}

function raiseSlowly(): void {
  const { workspaceFile, workspaceFolders } = vscode.workspace;
  const target = workspaceFile ? ['--file-uri', workspaceFile.toString()] : ['--folder-uri', workspaceFolders?.[0].uri.toString() ?? ''];
  if (!target[1]) { // an empty window cannot be found this way
    if (MAC) spawn('open', [path.resolve(vscode.env.appRoot, '../../..')], { stdio: 'ignore' }).on('error', () => {}); // at least the app
    return;
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(ELECTRON|VSCODE)_/.test(name)));
  if (MAC) {
    spawn(path.join(vscode.env.appRoot, 'bin', 'code'), [...userData, ...target], { env, stdio: 'ignore' }).on('error', () => {});
    return;
  }
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', raiseScript, process.execPath, ...userData, ...target];
  spawn('powershell.exe', args, { env, stdio: 'ignore', windowsHide: true }).on('error', () => {});
}

export function deactivate(): void {
  localHost?.deactivate();
  stopped = true;
  socket?.destroy();
}

function connected(): boolean | Promise<boolean> {
  if (socket) return true;
  connecting ??= (stopped ? open() : connect()).finally(() => (connecting = undefined)); // after Quit, only join one that runs
  return connecting;
}

// Finds the running widget, or starts one. An extra copy started by another window exits by itself.
async function connect(): Promise<boolean> {
  for (let attempt = 0; attempt < 40 && !stopped; attempt++) {
    if (await open()) return true;
    if (attempt % 8 === 0) { // again every 2 seconds: the first one exits if an older widget is still closing
      await startWidget();
    }
    await sleep(250);
  }
  return false;
}

/** Lets a hook on this PC start the widget when no VS Code is open, and the widget find VS Code's own Node.js. */
async function tellHooks(): Promise<void> {
  const base = path.join(os.homedir(), '.beekeeper');
  await mkdir(base, { recursive: true, mode: 0o700 });
  await writeFile(path.join(base, 'widget.json'), JSON.stringify({ path: widgetPath, node: process.execPath }));
}

async function startWidget(): Promise<void> {
  const failed = (error: Error) => {
    stopped = true; // or every window would repeat this every 2 seconds
    vscode.window.showErrorMessage(`Beekeeper could not start its widget: ${error.message}. Run "Beekeeper: Show Sessions" to try again.`);
  };
  try {
    await tellHooks();
    spawn(widgetPath, ['--on-demand'], { detached: true, stdio: 'ignore' }).on('error', failed).unref();
  } catch (error) {
    failed(error as Error);
  }
}

async function open(): Promise<boolean> {
  let endpoint: { port: number; token: string; process: number; version: string };
  try {
    endpoint = JSON.parse(await readFile(ENDPOINT, 'utf8'));
  } catch {
    return false;
  }
  try {
    process.kill(endpoint.process, 0);
  } catch (error) { // the widget is gone, and another program may have its port by now
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') return false; // on Windows it may run as administrator
  }
  const attempt = net.connect(endpoint.port, '127.0.0.1');
  const ok = await new Promise<boolean>((resolve) => {
    attempt.once('connect', () => resolve(true));
    attempt.on('error', () => resolve(false));
  });
  if (!ok) return false;
  if (!stopped && isOlder(endpoint.version)) {
    attempt.destroy();
    try {
      process.kill(endpoint.process); // left from before an update
      for (let i = 0; i < 40; i++) {
        await sleep(50);
        process.kill(endpoint.process, 0); // throws once it is gone. Until then a new widget would exit as a duplicate
      }
    } catch {}
    return false;
  }

  socket = attempt;
  attempt.on('close', () => {
    socket = undefined;
    for (const close of [...notifications.values()]) close(); // the next widget sends them again
    showSessions([]);
    receive({ type: 'closed' });
    // The widget crashed or was replaced. After Quit, stay disconnected.
    if (!stopped) setTimeout(connected, 1000);
  });
  createInterface({ input: attempt }).on('line', (line) => receive(JSON.parse(line))).on('error', () => {});
  write({ type: 'hello', token: endpoint.token });
  sendConfig();
  reportFocus();
  receive({ type: 'connected' }); // the host extension sends its open items again
  return true;
}

function isOlder(running: string): boolean {
  return running !== version && running.localeCompare(version, 'en', { numeric: true }) < 0;
}

const HEADINGS = { waiting: 'Needs you', finished: 'Finished', busy: 'Working', active: 'Active', idle: 'Idle', closed: 'Closed' };
const ICONS = { waiting: 'bell-dot', finished: 'pass', busy: 'sync', active: 'circle-filled', idle: 'circle-outline', closed: 'history' };

function showSessions(list: ListedSession[]): void {
  sessions = list;
  const count = (status: ListedSession['status']) => list.filter((session) => session.status === status).length;
  const news = count('waiting') + count('finished');
  statusBar.text = `$(${count('waiting') ? 'bell-dot' : 'hubot'}) ${news ? `${news}/` : ''}${list.length - count('closed')}`;
  statusBar.tooltip = `Agent sessions: ${list.length - count('closed')}. ${count('waiting')} need you, ${count('finished')} finished, ${count('busy')} working.`;
  statusBar.accessibilityInformation = { label: statusBar.tooltip };
  if (picker) fill(picker);
}

/** Opens the list of sessions. It stays up to date while it is open. */
async function pickSession(): Promise<void> {
  stopped = false;
  picker = vscode.window.createQuickPick<SessionItem>();
  const mine = picker;
  mine.placeholder = 'Go to an agent session';
  mine.matchOnDescription = true;
  mine.keepScrollPosition = true;
  mine.buttons = [{ iconPath: new vscode.ThemeIcon('comment-discussion'), tooltip: 'Show Requests and Results' }];
  mine.onDidTriggerButton(() => {
    mine.hide();
    vscode.commands.executeCommand('beekeeper.start');
  });
  mine.onDidAccept(() => {
    const session = mine.selectedItems[0]?.session;
    mine.hide();
    if (session) write({ type: 'clicked', host: session.host, sessionId: session.sessionId, title: session.title });
  });
  mine.onDidHide(() => {
    if (picker === mine) picker = undefined;
    mine.dispose();
  });
  fill(mine);
  mine.show();
  mine.busy = true;
  await connected();
  mine.busy = false;
}

function fill(quickPick: vscode.QuickPick<SessionItem>): void {
  const active = quickPick.activeItems[0]?.session;
  const items: SessionItem[] = [];
  let heading: string | undefined;
  for (const session of sessions) {
    if (heading !== HEADINGS[session.status]) items.push({ label: (heading = HEADINGS[session.status]), kind: vscode.QuickPickItemKind.Separator });
    items.push({ label: `$(${ICONS[session.status]}) ${withoutIcons(session.title)}`, description: withoutIcons(session.from), session });
  }
  quickPick.items = items.length ? items : [{ label: 'No sessions running' }];
  const same = items.find(({ session }) => active && session?.host === active.host && session.sessionId === active.sessionId);
  if (same) quickPick.activeItems = [same];
}

/** VS Code would take $(text) for an icon and leave it out. */
const withoutIcons = (text: string) => text.replaceAll('$(', '$\u200b(');

/** Shows news of a session in this window. Of all notifications, VS Code closes only that of a progress for us, so it is one. */
function notify({ host, id, sessionId, title, subtitle, body, stays }: Extract<FromWidget, { type: 'notify' }>): void {
  const key = JSON.stringify([host, sessionId]);
  notifications.get(key)?.(); // only the latest of each session
  // VS Code would make a link of [text](command:...), which an agent can write too, and run the command on a click.
  const text = withoutIcons(`${title.slice(0, 200)} (${subtitle})${NEW_LINE}${body}`.replaceAll('](', '] ('));
  // VS Code gives it no × of its own. A parenthesis, as in the name of a host, would end the link.
  const argument = encodeURIComponent(JSON.stringify([key])).replace(/[()]/g, (c) => (c === '(' ? '%28' : '%29'));
  const dismiss = `${NEW_LINE}[Dismiss](command:beekeeper.dismiss?${argument} "Close this notification")`;
  // Undocumented: a text here names the button, which is Cancel otherwise.
  const options = { location: vscode.ProgressLocation.Notification, title: text + dismiss, cancellable: 'Open' as unknown as boolean };
  vscode.window.withProgress(options, (progress, token) => new Promise<void>((resolve) => {
    progress.report({ increment: 0 }); // or a bar moves all the time
    let seconds = 10; // as long as VS Code shows others, and as there only while the user is in the window
    const timer = setInterval(() => {
      if (!stays && vscode.window.state.focused && --seconds === 0) close();
    }, 1000);
    const close = () => {
      clearInterval(timer);
      if (notifications.get(key) === close) notifications.delete(key);
      resolve();
    };
    notifications.set(key, close);
    token.onCancellationRequested(() => {
      close();
      write({ type: 'clicked', host, id, sessionId, title });
    });
  }));
}

/** Opens a window for a session of a computer that has none: the last folder there if it holds the session's, or else that. */
function openFolder({ cwd, folder }: Extract<FromWidget, { type: 'open folder' }>): void {
  const last = folder ? vscode.Uri.parse(folder) : undefined;
  const own = last && last.scheme !== 'file' ? last.with({ path: cwd }) : vscode.Uri.file(cwd);
  const holds = last && `${own.path}/`.startsWith(`${last.path.replace(/\/$/, '')}/`);
  vscode.commands.executeCommand('vscode.openFolder', holds ? last : own, { forceNewWindow: true });
}

function receive(message: FromWidget | ToHost): void {
  if (message.type === 'window') {
    handle = message.handle;
    return;
  }
  if (message.type === 'not raised') return raiseSlowly();
  if (message.type === 'notify') return notify(message);
  if (message.type === 'list') return showSessions(message.sessions);
  if (message.type === 'open folder') {
    openFolder(message);
    return;
  }
  if (message.type === 'nowhere') {
    vscode.window.showInformationMessage(withoutIcons(message.text));
    return;
  }
  if (message.type === 'unnotify') return notifications.get(JSON.stringify([message.host, message.sessionId]))?.();
  if (message.type === 'quit') stopped = true;
  if ('host' in message && message.host !== hostName) return; // not the business of this window's host
  // Fails when the host extension is not installed in this window, which is fine.
  vscode.commands.executeCommand('beekeeper.host.receive', message).then(undefined, () => {});
}

function write(message: ToWidget): boolean {
  if (!socket) return false;
  socket.write(JSON.stringify(message) + '\n');
  return true;
}

function sendConfig(): void {
  const { foldAfterSeconds, sound, showIcon, notifications } = vscode.workspace.getConfiguration('beekeeper');
  const folder = vscode.workspace.workspaceFolders?.[0].uri.toString(); // to open it again once it is closed
  write({ type: 'config', foldAfterSeconds, sound, showIcon, notifications, folder });
}
