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
const vscode = {
  TextEditorSelectionChangeKind: {},
  commands: {
    registerCommand: (name, run) => ((commands[name] = run), disposable),
    executeCommand: async (name, message) => name === 'beekeeper.send' && !!sent.push(message),
  },
  workspace: {},
  window: {
    state: { focused: false },
    terminals: [],
    tabGroups: { activeTabGroup: {}, all: [], onDidChangeTabs: () => disposable, onDidChangeTabGroups: () => disposable },
    createTerminal: (options) => (opened.push(options), { show() {} }),
    onDidChangeTextEditorSelection: () => disposable,
    onDidChangeActiveTerminal: () => disposable,
    onDidOpenTerminal: () => disposable,
  },
};
const load = Module._load;
Module._load = (request, ...rest) => (request === 'vscode' ? vscode : load(request, ...rest));
const context = { subscriptions: [], extension: { packageJSON: { version: '0' } } };
let agent;
after(() => {
  for (const { dispose } of context.subscriptions) dispose();
  agent?.kill();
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
  assert.deepEqual(opened, [{ name: 'my work', shellPath: 'tmux', shellArgs: ['attach', '-t', '=my work:@1'] }]);
});
