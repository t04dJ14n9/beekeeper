// Runs the compiled local extension with stand-ins for VS Code and the widget: a request shown inside VS Code.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import Module, { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { after, test } from 'node:test';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'beekeeper-')));
process.env.HOME = process.env.USERPROFILE = home; // nothing here may touch the real one
process.env.LOCALAPPDATA = process.env.APPDATA = home;
const data = path.join(process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support') : home, 'agent-notifier');

const settings = { foldAfterSeconds: 10, sound: false, showIcon: true, notifications: 'vscode' };
const shown = [];
const disposable = { dispose() {} };
const vscode = {
  env: {},
  extensions: { getExtension: () => ({}) }, // so that the host half does not start here
  commands: { registerCommand: () => disposable, executeCommand: async () => {} },
  workspace: { onDidChangeConfiguration: () => disposable, getConfiguration: () => settings },
  window: {
    state: { focused: true },
    onDidChangeWindowState: () => disposable,
    showInformationMessage: async (...args) => (shown.push(args), args[1]), // the user clicks the button
  },
};
const load = Module._load;
Module._load = (request, ...rest) => (request === 'vscode' ? vscode : load(request, ...rest));
const extension = createRequire(import.meta.url)('../extension-local/out/extension.js');

const widget = net.createServer().listen(0, '127.0.0.1');
await once(widget, 'listening');
after(() => {
  extension.deactivate();
  widget.close();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});

test('a request shows in VS Code without links that run commands, and Open tells the widget', { timeout: 20_000 }, async () => {
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'endpoint.json'), JSON.stringify({ port: widget.address().port, token: 't', process: process.pid, version: '1.0.0' }));
  extension.activate({
    subscriptions: [], extension: { packageJSON: { version: '1.0.0' } },
    asAbsolutePath: (file) => path.join(home, file), globalStorageUri: { fsPath: path.join(home, 'Code', 'User', 'globalStorage', 'x') },
  });
  const [socket] = await once(widget, 'connection');
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  const next = async (type) => {
    for (;;) {
      const message = JSON.parse((await lines.next()).value);
      if (message.type === type) return message;
    }
  };
  assert.deepEqual(await next('config'), { type: 'config', ...settings });

  const from = { host: 'elsewhere', id: '1', sessionId: 's', title: 'Fix it' }; // also from a host that is not this window's
  socket.write(JSON.stringify({ type: 'notify', ...from, subtitle: 'demo · elsewhere', body: 'Allow Bash? echo [this](command:evil)' }) + '\n');
  assert.deepEqual(await next('clicked'), { type: 'clicked', ...from });
  assert.deepEqual(shown, [['Fix it (demo · elsewhere): Allow Bash? echo [this] (command:evil)', 'Open']]);
});
