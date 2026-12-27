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
  env: {}, ProgressLocation: { Notification: 15 },
  extensions: { getExtension: () => ({}) }, // so that the host half does not start here
  commands: { registerCommand: () => disposable, executeCommand: async () => {} },
  workspace: { onDidChangeConfiguration: () => disposable, getConfiguration: () => settings },
  window: {
    state: { focused: true },
    onDidChangeWindowState: () => disposable,
    withProgress: (options, task) => {
      const one = { ...options, open: true };
      shown.push(one);
      return task({ report() {} }, { onCancellationRequested: (click) => (one.click = click) }).then(() => (one.open = false));
    },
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

test('a request shows in VS Code without links that run commands, one for each session, and Open tells the widget', { timeout: 20_000 }, async () => {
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

  const send = (message) => socket.write(JSON.stringify(message) + '\n');
  const until = async (condition) => { while (!condition()) await new Promise((resolve) => setTimeout(resolve, 10)); };
  const from = { host: 'elsewhere', id: '1', sessionId: 's', title: 'Fix it' }; // also from a host that is not this window's
  const news = { type: 'notify', ...from, subtitle: 'demo · elsewhere', stays: true };
  send({ ...news, body: 'Allow Bash? echo [this](command:evil) $(date)' });
  send({ ...news, sessionId: 'other', body: 'Another session' });
  send({ ...news, id: '2', body: 'Later' });
  await until(() => shown.length === 3);
  assert.equal(shown[0].title.replace(/\u3000+/, '\n'), 'Fix it (demo · elsewhere)\nAllow Bash? echo [this] (command:evil) $\u200b(date)');
  await until(() => !shown[0].open); // a session has only its latest
  assert.deepEqual(shown.map(({ open, cancellable }) => [open, cancellable]), [[false, 'Open'], [true, 'Open'], [true, 'Open']]);
  shown[2].click();
  assert.deepEqual(await next('clicked'), { type: 'clicked', ...from, id: '2' });
  send({ type: 'unnotify', host: 'elsewhere', sessionId: 'other' });
  await until(() => shown.every(({ open }) => !open));
});
