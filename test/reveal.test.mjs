// Runs the compiled host extension with stand-ins for VS Code and tmux: opening a session whose tmux client is elsewhere.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import Module, { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'beekeeper-')));
process.env.HOME = process.env.USERPROFILE = home; // nothing here may touch the real one
delete process.env.CLAUDE_CONFIG_DIR;

const disposable = { dispose() {} };
const commands = {};
const sent = [];
const opened = [];
const links = [];
const vscode = {
  TextEditorSelectionChangeKind: {},
  commands: {
    registerCommand: (name, run) => ((commands[name] = run), disposable),
    executeCommand: async (name, message) => name === 'beekeeper.send' && !!sent.push(message),
  },
  workspace: {},
  extensions: { getExtension: () => ({}) },
  env: { uriScheme: 'vscode', openExternal: async (uri) => links.push(uri) },
  Uri: { from: ({ scheme, authority, path: at }) => `${scheme}://${authority}${at}` },
  TabInputCustom: class {}, TabInputWebview: class {}, TabInputTerminal: class {}, TabInputText: class {}, TabInputTextDiff: class {},
  window: {
    state: { focused: false },
    terminals: [],
    tabGroups: { activeTabGroup: {}, all: [], onDidChangeTabs: () => disposable, onDidChangeTabGroups: () => disposable },
    createTerminal: (options) => (opened.push(options), { show() {}, sendText: (text) => (options.text = text) }),
    onDidChangeTextEditorSelection: () => disposable,
    onDidChangeActiveTerminal: () => disposable,
    onDidOpenTerminal: () => disposable,
    onDidChangeWindowState: () => disposable,
  },
};
const load = Module._load;
Module._load = (request, ...rest) => (request === 'vscode' ? vscode : load(request, ...rest));
const context = { subscriptions: [], extension: { packageJSON: { version: '0' } } };
let agent;
let codex;
after(() => {
  for (const { dispose } of context.subscriptions) dispose();
  agent?.kill();
  codex?.kill();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});

test('a tmux session shown elsewhere opens here only when no other window has it', { skip: process.platform === 'win32', timeout: 20_000 }, async () => {
  agent = spawn('sleep', ['60']);
  await once(agent, 'spawn');
  // The pane runs the agent. Its client is a process that no terminal of this window has.
  fs.writeFileSync(path.join(home, 'tmux'), `#!/bin/sh\ncase $1 in\n  list-panes) echo "${agent.pid} %1 @1 my work" ;;\n  list-clients) echo "1 ${agent.pid} attached my work" ;;\nesac\n`, { mode: 0o755 });
  process.env.PATH = `${home}${path.delimiter}${process.env.PATH}`;
  fs.mkdirSync(path.join(home, '.claude', 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'sessions', `${agent.pid}.json`), JSON.stringify({ pid: agent.pid, sessionId: 's1', cwd: '/x/demo', kind: 'interactive', entrypoint: 'cli', status: 'idle', updatedAt: 5 }));

  createRequire(import.meta.url)('../extension-host/out/extension.js').activate(context);
  const until = async (condition) => { while (!condition()) await new Promise((resolve) => setTimeout(resolve, 50)); };
  await until(() => sent.some(({ type }) => type === 'sessions'));
  const { host, sessions: [{ updatedAt }] } = sent.find(({ type }) => type === 'sessions');
  assert.equal(updatedAt, 5); // tells when it last did something

  await commands['beekeeper.host.receive']({ type: 'reveal', host, sessionId: 's1' });
  assert.ok(sent.some(({ type, sessionId }) => type === 'not here' && sessionId === 's1'));
  assert.equal(opened.length, 0);
  await commands['beekeeper.host.receive']({ type: 'reveal', host, sessionId: 's1', attach: true });
  assert.deepEqual(opened, [{ name: 'my work', shellPath: 'tmux', shellArgs: ['attach', '-t', '=my work:@1.%1'] }]);

  // Codex runs its threads in one process that belongs to no window. The panel can show any of them.
  const thread = (sessionId) => fs.writeFileSync(path.join(home, '.beekeeper', 'agents', `${sessionId}.json`), JSON.stringify({ pid: process.ppid, sessionId, cwd: '/x/demo', agent: 'codex', app: 'vscode', status: 'idle', updatedAt: 5, host }));
  const missing = (id) => sent.filter(({ type, sessionId }) => type === 'not here' && sessionId === id).length;
  thread('t1');
  vscode.window.state.focused = true;
  await commands['beekeeper.host.receive']({ type: 'reveal', host, sessionId: 't1' });
  assert.deepEqual([missing('t1'), links.length], [1, 0]);
  await commands['beekeeper.host.receive']({ type: 'reveal', host, sessionId: 't1', attach: true });
  assert.deepEqual([missing('t1'), links], [1, ['vscode://openai.chatgpt/local/t1']]);

  // Unless a terminal has it, here one in tmux without a client.
  thread('t2');
  codex = spawn('sh', ['-c', 'sleep 60; :', 'resume', 't2'], { argv0: 'codex', stdio: 'ignore' });
  await once(codex, 'spawn');
  fs.writeFileSync(path.join(home, 'tmux'), `#!/bin/sh\n[ $1 = list-panes ] && echo "${codex.pid} %2 @2 other"\nexit 0\n`);
  await commands['beekeeper.host.receive']({ type: 'reveal', host, sessionId: 't2' });
  assert.deepEqual([links.length, opened.at(-1).shellArgs], [1, ['attach', '-t', '=other:@2.%2']]);

  // One whose window is closed goes on in a new terminal, in its folder.
  const reveal = (sessionId, session) => commands['beekeeper.host.receive']({ type: 'reveal', host, sessionId, attach: true, session });
  await reveal('gone', { cwd: home, entrypoint: 'cli' });
  assert.deepEqual(opened.at(-1), { cwd: home, text: 'claude --resume gone' });
  await reveal('gone2', { cwd: home, agent: 'codex', app: 'cli' });
  assert.equal(opened.at(-1).text, 'codex resume gone2');
  await reveal('gone-cursor', { cwd: home, agent: 'cursor' });
  assert.equal(opened.at(-1).text, 'cursor-agent --resume gone-cursor');
  const before = opened.length;
  await reveal('x; rm -rf y', { cwd: home });
  const result = path.join(home, '.beekeeper', 'items', 'result.json');
  fs.writeFileSync(result, JSON.stringify({ id: 'result', type: 'finished', host, sessionId: 'gone3', time: Date.now() }));
  await commands['beekeeper.host.receive']({ type: 'reveal', host, id: 'result', sessionId: 'gone3', attach: true, session: { cwd: path.join(home, 'no such folder') } });
  assert.ok(fs.existsSync(result), 'a failed attempt must keep the result');
  const newer = path.join(home, '.beekeeper', 'items', 'newer.json');
  fs.writeFileSync(newer, JSON.stringify({ id: 'newer', type: 'finished', host, sessionId: 'gone3', time: Date.now() }));
  await commands['beekeeper.host.receive']({ type: 'reveal', host, id: 'result', sessionId: 'gone3', attach: true, session: { cwd: home } });
  assert.ok(!fs.existsSync(result) && fs.existsSync(newer), 'a successful retry clears only the result that was clicked');
  vscode.env.openExternal = async () => false;
  await reveal('declined', { cwd: home, agent: 'codex', app: 'vscode' });
  assert.equal(missing('declined'), 1);
  // Nor one that is at work out of reach.
  fs.writeFileSync(path.join(home, 'tmux'), '#!/bin/sh\nexit 0\n');
  const claude = path.join(home, '.claude', 'sessions', `${agent.pid}.json`);
  const busy = { ...JSON.parse(fs.readFileSync(claude, 'utf8')), status: 'busy', cwd: home };
  fs.writeFileSync(claude, JSON.stringify(busy));
  await reveal('s1');
  assert.deepEqual([opened.length, missing('x; rm -rf y'), missing('gone3'), missing('s1')], [before + 1, 1, 1, 2]);
  fs.writeFileSync(claude, JSON.stringify({ ...busy, status: 'idle' }));
  await until(() => !fs.existsSync(path.join(home, '.beekeeper', 'claim-s1'))); // from the first time
  await reveal('s1');
  assert.equal(opened.at(-1).text, 'claude --resume s1');
});
