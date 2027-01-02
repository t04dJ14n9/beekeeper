// Runs the compiled host extension with a stand-in for VS Code and a real terminal: which session is on screen?
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import Module, { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const WINDOWS = process.platform === 'win32';
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'beekeeper-')));
process.env.HOME = process.env.USERPROFILE = home; // nothing here may touch the real one
delete process.env.CLAUDE_CONFIG_DIR;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const listeners = {};
const on = (name) => (listener) => ((listeners[name] = listener), { dispose() {} });
class TabInputText {}
class TabInputTextDiff {}
class TabInputWebview { viewType = 'markdown.preview'; }
class TabInputCustom {}
class TabInputTerminal {}
const sent = [];
const commands = {};
const opens = [];
const activeTabGroup = { activeTab: { input: new TabInputText() } };
const vscode = {
  TabInputText, TabInputTextDiff, TabInputWebview, TabInputCustom, TabInputTerminal,
  TextEditorSelectionChangeKind: { Keyboard: 1, Mouse: 2, Command: 3 },
  commands: {
    registerCommand: (name, run) => { commands[name] = run; return { dispose() {} }; },
    executeCommand: async (name, ...args) => {
      if (name === 'vscode.openWith') opens.push(args);
      if (name === 'beekeeper.send') return !!sent.push(args[0]);
    },
  },
  window: {
    state: { focused: true },
    terminals: [],
    tabGroups: { activeTabGroup, all: [activeTabGroup], onDidChangeTabs: on('tabs'), onDidChangeTabGroups: on('groups') },
    onDidChangeTextEditorSelection: on('selection'),
    onDidChangeActiveTerminal: on('terminal'),
    onDidOpenTerminal: on('opened'),
    onDidChangeWindowState: on('window'),
  },
};
const load = Module._load;
Module._load = (request, ...rest) => (request === 'vscode' ? vscode : load(request, ...rest));

const context = { subscriptions: [], extension: { packageJSON: { version: '0' } } };
let script;
after(() => {
  for (const { dispose } of context.subscriptions) dispose();
  if (script) process.kill(-script.pid, 'SIGKILL');
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});

/** Waits until the last report names this session. `meanwhile` runs before each look. */
async function reported(sessionId, meanwhile = () => {}) {
  const last = () => sent.filter(({ type }) => type === 'viewing').at(-1);
  for (const end = Date.now() + 15_000; Date.now() < end; await sleep(250)) {
    meanwhile();
    if (last()?.sessionId === sessionId) return;
  }
  assert.equal(last()?.sessionId, sessionId);
}

test('a session counts as on screen by where the user last was', { skip: WINDOWS }, async () => {
  // One process stands for both the shell and the agent in it. A Mac's `script` takes no socket for its input, as Node.js
  // would give it, so another `cat` passes that on.
  const inside = "sh -c 'echo $$; exec cat'";
  const command = process.platform === 'darwin' ? `script -q /dev/null ${inside}` : `script -qc "${inside.replace('$$', '\\$\\$')}" /dev/null`;
  script = spawn('sh', ['-c', `cat | ${command}`], { stdio: ['pipe', 'pipe', 'inherit'], detached: true });
  const pid = Number.parseInt(await new Promise((resolve) => script.stdout.setEncoding('utf8').once('data', resolve)), 10);
  assert.ok(pid, 'no terminal');
  fs.mkdirSync(path.join(home, '.claude', 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'sessions', `${pid}.json`), JSON.stringify({ pid, sessionId: 's1', cwd: '/x/demo', kind: 'interactive', entrypoint: 'cli', status: 'busy', updatedAt: 1 }));
  vscode.window.activeTerminal = { processId: Promise.resolve(pid) };
  createRequire(import.meta.url)('../extension-host/out/extension.js').activate(context);

  listeners.terminal(); // the user switches to the terminal
  await reported('s1');

  activeTabGroup.activeTab = { input: new TabInputWebview() }; // a preview was open above it all along
  await sleep(1200);
  await reported('s1');

  activeTabGroup.activeTab = { input: new TabInputText() };
  listeners.selection({ kind: 2 }); // a click into a file
  await reported(null);

  await reported('s1', () => script.stdin.write('\n')); // back in the terminal, as only its input shows

  listeners.selection({ kind: 2 }); // and into the file again
  await reported(null);

  vscode.window.state.focused = false;
  listeners.terminal();
  await sleep(1200);
  await reported(null); // another program is in front

  // In tmux, which tells whether the terminal has the focus once it was seen without it, here when the window lost it.
  const flags = (value) => fs.writeFileSync(path.join(home, 'tmux'), `#!/bin/sh\n[ $1 = list-clients ] && echo "${pid} ${pid} attached${value} work"\nexit 0\n`, { mode: 0o755 });
  process.env.PATH = `${home}${path.delimiter}${process.env.PATH}`;
  flags('');
  listeners.window({ focused: false });
  await sleep(1000);
  flags(',focused');
  activeTabGroup.activeTab = { input: new TabInputWebview() };
  vscode.window.state.focused = true;
  await reported('s1'); // in spite of the preview above it

  // The window loses the focus while tmux is asked, and tmux knows first: the window still shows the session.
  const asked = path.join(home, 'asked');
  fs.writeFileSync(path.join(home, 'tmux'), `#!/bin/sh\n[ $1 = list-clients ] && : > '${asked}' && sleep 0.3 && echo "${pid} ${pid} attached work"\nexit 0\n`);
  while (!fs.existsSync(asked)) await sleep(10);
  vscode.window.state.focused = false;
  await reported(null);
  assert.deepEqual(sent.filter(({ type }) => type === 'viewing').at(-1).shown, ['s1']);

  // Cursor Agent CLI shares the terminal and tmux rules. Change panes without changing the VS Code terminal.
  fs.rmSync(path.join(home, '.claude', 'sessions', `${pid}.json`));
  fs.writeFileSync(path.join(home, '.beekeeper', 'agents', 'cursor.json'), JSON.stringify({
    pid, sessionId: 'cursor', agent: 'cursor', cwd: '/x/demo', status: 'busy', updatedAt: Date.now(),
  }));
  flags(',focused');
  vscode.window.state.focused = true;
  await reported('cursor');
  fs.writeFileSync(path.join(home, 'tmux'), `#!/bin/sh\necho "${pid} 99999999 attached,focused work"\n`);
  await reported(null);
  fs.writeFileSync(path.join(home, 'tmux'), '#!/bin/sh\nexit 0\n');
  listeners.terminal();
  await reported('cursor');
  vscode.window.state.focused = false;
  await reported(null);
});

test('tabs confirm viewing, while a possible side bar only quiets results', { skip: WINDOWS }, async () => {
  const chats = [];
  after(() => chats.forEach((chat) => chat.kill()));
  const chat = (sessionId, name) => {
    const { pid } = chats[chats.push(spawn('sleep', ['60'], { stdio: 'ignore' })) - 1];
    fs.writeFileSync(path.join(home, '.claude', 'sessions', `${pid}.json`), JSON.stringify({ pid, sessionId, name, cwd: '/x/demo', kind: 'interactive', entrypoint: 'claude-vscode', status: 'busy', updatedAt: 1 }));
  };
  const prompt = (sessionId) => fs.writeFileSync(path.join(home, '.beekeeper', 'prompted', sessionId), '""');
  const seen = async (...ids) => {
    const last = () => sent.filter(({ type }) => type === 'viewing').at(-1).sessionIds.toSorted();
    for (const end = Date.now() + 5000; Date.now() < end && last().join() !== ids.join(); await sleep(100));
    assert.deepEqual(last(), ids);
  };
  const sidebar = async (id) => {
    const last = () => sent.filter(({ type }) => type === 'viewing').at(-1);
    for (const end = Date.now() + 5000; Date.now() < end && last().sidebar !== id; await sleep(100));
    assert.equal(last().sidebar, id);
    assert.ok(!last().sessionIds.includes(id));
  };
  vscode.window.activeTerminal = undefined;
  vscode.window.state.focused = true;
  activeTabGroup.activeTab = { input: new TabInputText() };
  chat('c1', 'Fix the login test');
  chat('c2', 'Refactor the parser');
  listeners.selection({ kind: 2 });
  await sleep(50);
  prompt('c1'); // in the side bar
  await sidebar('c1');
  vscode.window.state.focused = false;
  await sidebar(undefined);
  assert.deepEqual(sent.filter(({ type }) => type === 'viewing').at(-1).shown, []);
  vscode.window.state.focused = true;
  await sidebar('c1');
  listeners.selection({ kind: 2 });
  await sleep(1200);
  await sidebar('c1'); // a click into a file does not hide the side bar
  listeners.terminal();
  await sidebar(undefined);
  await sleep(50);
  prompt('c1');
  await sidebar('c1');

  // Two tabs side by side, while the user is in neither.
  const claude = (label) => ({ activeTab: { label, input: Object.assign(new TabInputWebview(), { viewType: 'mainThreadWebview-claudeVSCodePanel' }) } });
  vscode.window.tabGroups.all = [activeTabGroup, claude('Refactor the par…')];
  await seen('c2');
  await sidebar('c1');
  vscode.window.tabGroups.all = [claude('Fix the login test'), claude('Refactor the parser')];
  await seen('c1', 'c2');

  // A chat in a tab is hidden once another tab is in front, unlike one in the side bar.
  prompt('c2');
  vscode.window.tabGroups.all = [activeTabGroup];
  await sleep(50);
  listeners.selection({ kind: 2 });
  await seen();

  await sidebar(undefined);

  // A new chat of Codex: the address of its tab never tells the thread.
  const codex = { activeTab: { label: 'new', input: Object.assign(new TabInputCustom(), { uri: { scheme: 'openai-codex', path: '/extension/panel/new' } }) } };
  const thread = (sessionId) => fs.writeFileSync(path.join(home, '.beekeeper', 'agents', `${sessionId}.json`), JSON.stringify({ pid: chats[0].pid, sessionId, cwd: '/x/demo', agent: 'codex', app: 'vscode', status: 'busy', updatedAt: 1 }));
  vscode.window.tabGroups = { ...vscode.window.tabGroups, activeTabGroup: codex, all: [codex] };
  listeners.tabs();
  await seen();
  await sleep(50);
  thread('t1');
  prompt('t1');
  await seen('t1');
  await sleep(50);
  listeners.selection({ kind: 2 }); // in a file beside it
  thread('t2');
  await sleep(1200);
  await seen('t1');

  // A reveal must use the same tab identity as the visibility check, even when its URI still says "new".
  const original = codex.activeTab;
  codex.activeTab = { input: new TabInputText() };
  original.group = codex;
  codex.viewColumn = 2;
  codex.tabs = [codex.activeTab, original];
  await seen();
  const local = sent.find(({ type }) => type === 'sessions').host;
  await commands['beekeeper.host.receive']({ type: 'reveal', host: local, sessionId: 't1' });
  assert.deepEqual(opens, [[original.input.uri, 'chatgpt.conversationEditor', 2]]);

  // The user opens a terminal before the hook finishes recording a side bar prompt.
  const turnStartedAt = Date.now();
  await sleep(20);
  listeners.opened();
  await sleep(20);
  fs.writeFileSync(path.join(home, '.beekeeper', 'agents', 't3.json'), JSON.stringify({
    pid: chats[0].pid, sessionId: 't3', cwd: '/x/demo', agent: 'codex', app: 'vscode', status: 'busy', updatedAt: Date.now(), turnStartedAt,
  }));
  prompt('t3');
  await sleep(1100);
  assert.equal(sent.filter(({ type }) => type === 'viewing').at(-1).sidebar, undefined);
  fs.rmSync(path.join(home, '.beekeeper', 'agents', 't3.json'));

  // This tab was already behind an editor on the first poll, so it never entered the active-tab history.
  const hidden = { input: Object.assign(new TabInputCustom(), { uri: { scheme: 'openai-codex', path: '/local/t2' } }) };
  const group = { activeTab: activeTabGroup.activeTab, tabs: [activeTabGroup.activeTab, hidden] };
  vscode.window.tabGroups = { ...vscode.window.tabGroups, activeTabGroup: group, all: [group] };
  prompt('t2');
  await sleep(50);
  listeners.selection({ kind: 2 });
  const { host } = sent.find(({ type }) => type === 'sessions');
  const items = path.join(home, '.beekeeper', 'items');
  const card = { host, sessionId: 't2', time: Date.now(), agent: 'codex', project: 'test', title: 'Hidden' };
  fs.writeFileSync(path.join(items, 'result.json'), JSON.stringify({ ...card, id: 'result', type: 'finished', text: 'Done' }));
  fs.writeFileSync(path.join(items, 'ask.json'), JSON.stringify({ ...card, id: 'ask', type: 'permission', held: true }));
  await sleep(1100);
  await seen();
  await sidebar(undefined);
  assert.ok(fs.existsSync(path.join(items, 'result.json')));
  assert.ok(!fs.existsSync(path.join(items, 'ask.answer')));
  group.tabs = [group.activeTab];
  await sleep(750); // observe the tab closing before the next prompt
  prompt('t2'); // a new prompt after the tab was closed, possibly in the side bar
  await sidebar('t2');
  assert.ok(fs.existsSync(path.join(items, 'result.json')));
  assert.ok(!fs.existsSync(path.join(items, 'ask.answer')));
  group.activeTab = hidden;
  group.tabs.push(hidden);
  await seen('t2');
  assert.ok(!fs.existsSync(path.join(items, 'result.json')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(items, 'ask.answer'))).type, 'seen');
});
