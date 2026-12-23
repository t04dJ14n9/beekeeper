// Runs on the machine that holds the workspace: the SSH host, or the PC for a local window.
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const vscode = require('vscode');
const core = require('./core.js');

const run = promisify(execFile);
const CLAUDE_EVENTS = { Stop: 10, UserPromptSubmit: 10, SessionEnd: 10, PermissionRequest: 86400 }; // seconds
const CODEX_EVENTS = { ...CLAUDE_EVENTS, SessionStart: 10, SessionEnd: 3, Interrupt: 3 }; // 3 is the most Codex allows for these two
const parents = new Map(); // process -> itself and its parents, which never change

const CURSOR_EVENTS = ['sessionStart', 'beforeSubmitPrompt', 'afterAgentResponse', 'stop', 'sessionEnd'];

let reporter;
let editorUsedAt = 0;
let terminalUsedAt = 0;
let viewing; // session id last reported, or null

function activate(context) {
  reporter = new core.Reporter(async (message) => {
    try {
      return await vscode.commands.executeCommand('agentNotifier.send', message);
    } catch {
      return false; // the local extension is not installed or not ready
    }
  });
  // A stable path for the hooks, since the extension's own folder changes with each version.
  for (const name of ['core.js', 'hook.js']) fs.copyFileSync(context.asAbsolutePath(name), path.join(core.BASE, name));

  const timer = setInterval(update, 500);
  const inEditor = (event) => {
    if (event.kind !== vscode.TextEditorSelectionChangeKind.Command) editorUsedAt = Date.now();
  };
  context.subscriptions.push(
    { dispose: () => clearInterval(timer) },
    vscode.commands.registerCommand('agentNotifier.host.receive', receive),
    vscode.commands.registerCommand('agentNotifier.installHooks', installHooks),
    vscode.window.onDidChangeTextEditorSelection(inEditor),
    vscode.window.onDidChangeActiveTerminal(() => (terminalUsedAt = Date.now())),
    vscode.window.onDidOpenTerminal(() => (terminalUsedAt = Date.now())),
  );
}

function deactivate() {
  reporter?.close();
}

async function update() {
  await reporter.tick();
  const now = (await sessionOnScreen()) ?? null;
  if (now) core.removeFinished(now);
  await letCodexAsk(now);
  if (now === viewing) return;
  if (await reporter.send({ type: 'viewing', host: core.HOST, sessionId: now })) viewing = now;
}

/** The Codex panel may show any of its threads, so being in its window is enough to stop holding their prompts. */
async function letCodexAsk(onScreen) {
  const { focused, active } = vscode.window.state;
  if (!focused || !active) return;
  const here = [onScreen];
  for (const s of core.readSessions()) if (s.app === 'vscode' && (await parentsOf(s.pid)).includes(process.pid)) here.push(s.sessionId);
  core.letCodexAsk((item) => here.includes(item.sessionId));
}

function receive(message) {
  if (message.type === 'connected') viewing = undefined;
  reporter.receive(message);
  if (message.type === 'reveal' && message.host === core.HOST) return reveal(message.sessionId);
}

/** The session the user is looking at in this window. Unsure means none: an extra card beats a missed one. */
async function sessionOnScreen() {
  const { focused, active } = vscode.window.state;
  if (!focused || !active) return undefined;
  const sessions = core.readSessions();

  const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  if (input instanceof vscode.TabInputWebview && /claude/i.test(input.viewType)) {
    const chats = [];
    for (const s of sessions) if (s.entrypoint === 'claude-vscode' && (await parentsOf(s.pid)).includes(process.pid)) chats.push(s);
    return chats.length === 1 ? chats[0].sessionId : undefined;
  }

  if (input instanceof vscode.TabInputCustom && input.uri.scheme === 'openai-codex') {
    return sessions.find((s) => input.uri.path === `/local/${s.sessionId}`)?.sessionId;
  }

  const terminal = vscode.window.activeTerminal;
  if (!terminal) return undefined;
  const session = await sessionIn(terminal, sessions);
  if (!session) return undefined;
  // VS Code keeps a terminal "active" while the user types in a file. Prompting the session proves otherwise.
  const usedAt = Math.max(terminalUsedAt, core.promptedAt(session.sessionId));
  return input instanceof vscode.TabInputTerminal || usedAt >= editorUsedAt ? session.sessionId : undefined;
}

/** VS Code never answers for a restored terminal whose process is gone. */
const shellOf = (terminal) => Promise.race([terminal.processId, new Promise((resolve) => setTimeout(resolve, 1000))]);

async function sessionIn(terminal, sessions) {
  const shell = await shellOf(terminal);
  if (!shell) return undefined;
  const client = (await tmuxClients()).find((c) => c.parents.includes(shell));
  const root = client ? client.panePid : shell;
  const found = [];
  for (const session of sessions) if ((await parentsOf(session.pid)).includes(root)) found.push(session);
  return found.sort((a, b) => b.updatedAt - a.updatedAt)[0]; // one may be suspended behind another
}

async function reveal(sessionId) {
  const session = core.readSessions().find((s) => s.sessionId === sessionId);
  if (!session) return;
  const chain = await parentsOf(session.pid);

  if (session.entrypoint === 'claude-vscode') {
    if (!chain.includes(process.pid)) return;
    await focusWindow();
    await vscode.commands.executeCommand('claude-vscode.editor.open', sessionId);
    return;
  }
  if (session.app === 'vscode') {
    if (!chain.includes(process.pid)) return;
    await focusWindow();
    // The address the Codex extension itself gives a thread's tab. Undocumented.
    const uri = vscode.Uri.from({ scheme: 'openai-codex', authority: 'route', path: `/local/${sessionId}` });
    await vscode.commands.executeCommand('vscode.openWith', uri, 'chatgpt.conversationEditor');
    return;
  }
  if (session.app === 'desktop') return; // the widget opens it
  const terminals = await Promise.all(vscode.window.terminals.map(async (terminal) => ({ terminal, shell: await shellOf(terminal) })));
  const show = async (shells) => {
    const found = terminals.find(({ shell }) => shells.includes(shell));
    if (!found) return false;
    await focusWindow();
    found.terminal.show();
    return true;
  };
  const places = (await tmux('list-panes', '-a', '-F', '#{pane_pid} #{pane_id} #{window_id} #{session_name}'))
    .filter(([pid]) => chain.includes(Number(pid)));
  if (!places.length) return show(chain);

  // Use a client that already shows this session's group. Never take over one that shows something else.
  const [, pane, window, name] = places[0];
  const clients = (await tmuxClients()).filter((c) => places.some((place) => place[3] === c.session));
  for (const client of clients) {
    if (!(await show(client.parents))) continue;
    await tmux('select-window', '-t', `=${client.session}:${window}`);
    await tmux('select-pane', '-t', pane);
    return;
  }
  // No client anywhere: one window attaches a new terminal, if possible one that has the project open.
  const here = vscode.workspace.workspaceFolders?.some(({ uri }) => !path.relative(uri.fsPath, session.cwd).startsWith('..'));
  if (!here) await new Promise((resolve) => setTimeout(resolve, 500));
  if (clients.length || !claim(sessionId)) return;
  await focusWindow();
  const terminal = vscode.window.createTerminal({ name, shellPath: 'tmux', shellArgs: ['attach', '-t', `=${name}:${window}`] });
  terminal.show();
}

/** Lets only one window act on a click. */
function claim(sessionId) {
  const file = path.join(core.BASE, `claim-${path.basename(sessionId)}`);
  try {
    fs.writeFileSync(file, '', { flag: 'wx' });
  } catch {
    return false;
  }
  setTimeout(() => fs.rmSync(file, { force: true }), 3000);
  return true;
}

const focusWindow = () => vscode.commands.executeCommand('agentNotifier.focusWindow').then(undefined, () => {});

/** Each output line, split at spaces. The last field may contain spaces, as session names can. */
async function tmux(command, ...args) {
  if (process.platform === 'win32') return [];
  try {
    const { stdout } = await run('tmux', [command, ...args]);
    const count = args.at(-1).split(' ').length;
    return stdout.trim().split('\n').filter(Boolean).map((line) => {
      const fields = line.split(' ');
      return [...fields.slice(0, count - 1), fields.slice(count - 1).join(' ')];
    });
  } catch {
    return []; // no tmux, or no server
  }
}

async function tmuxClients() {
  const clients = await tmux('list-clients', '-F', '#{client_pid} #{pane_pid} #{client_session}');
  return Promise.all(clients.map(async ([pid, panePid, session]) => (
    { panePid: Number(panePid), session, parents: await parentsOf(Number(pid)) }
  )));
}

async function parentsOf(pid) {
  if (!parents.has(pid)) parents.set(pid, core.processes().then((table) => core.climb(pid, table)));
  return parents.get(pid);
}

async function installHooks() {
  const home = os.homedir();
  const files = [[path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(home, '.claude'), 'settings.json'), CLAUDE_EVENTS, '']];
  const codexHome = process.env.CODEX_HOME ?? path.join(home, '.codex');
  if (fs.existsSync(codexHome)) files.push([path.join(codexHome, 'hooks.json'), CODEX_EVENTS, ' codex']);
  const cursorHome = path.join(home, '.cursor');
  if (fs.existsSync(cursorHome)) files.push([path.join(cursorHome, 'hooks.json'), CURSOR_EVENTS, ' cursor']);
  const answer = await vscode.window.showInformationMessage(
    `Add Agent Notifier's hooks to ${files.map(([file]) => file).join(' and ')} on ${core.HOST}?`,
    { modal: true, detail: 'Your other hooks stay, and a backup is saved next to each file. If a tool such as chezmoi manages these files, add the hooks there instead.' },
    'Add Hooks',
  );
  if (!answer) return;
  for (const file of files) addHooks(...file);
  vscode.window.showInformationMessage(`Hooks added. Sessions you start from now on will use them.${files.some(([, events]) => events === CODEX_EVENTS) ? ' Codex asks you to review them first.' : ''}`);
}

function addHooks(file, events, argument) {
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '{}';
  const settings = JSON.parse(text); // if this fails, VS Code shows the error and this file is not written
  settings.hooks ??= {};
  if (events === CURSOR_EVENTS) settings.version ??= 1;
  const command = `node "${path.join(core.BASE, 'hook.js').replaceAll('\\', '/')}"${argument}`;
  if (events === CURSOR_EVENTS) { // no groups, unlike the other two
    for (const event of events) {
      const hooks = (settings.hooks[event] ??= []);
      if (!hooks.some((hook) => hook.command === command)) hooks.push({ command, timeout: 10 });
    }
  } else for (const [event, timeout] of Object.entries(events)) {
    const groups = (settings.hooks[event] ??= []);
    if (groups.some((group) => group.hooks?.some((hook) => hook.command === command))) continue;
    const hook = { type: 'command', command, timeout };
    // Codex shows this instead of its own prompt while the hook waits.
    if (argument && event === 'PermissionRequest') hook.statusMessage = 'Waiting for Agent Notifier. Dismiss its card to answer here';
    groups.push({ hooks: [hook] });
  }
  if (text !== '{}') fs.writeFileSync(`${file}.agent-notifier-backup`, text, { mode: 0o600 });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n', { mode: 0o600 });
}

module.exports = { activate, deactivate };
