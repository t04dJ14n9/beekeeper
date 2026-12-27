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
const commands = {};
const disposable = { dispose() {} };
const statusBar = [];
const buttons = () => statusBar.filter(({ shown }) => shown).map(({ text }) => text);
let picker;
const vscode = {
  StatusBarAlignment: { Left: 1 }, QuickPickItemKind: { Separator: -1 }, ThemeIcon: class {}, ThemeColor: class {},
  env: {}, ProgressLocation: { Notification: 15 },
  extensions: { getExtension: () => ({}) }, // so that the host half does not start here
  commands: { registerCommand: (name, run) => ((commands[name] = run), disposable), executeCommand: async () => {} },
  workspace: { onDidChangeConfiguration: () => disposable, getConfiguration: () => settings },
  window: {
    createStatusBarItem: () => {
      const item = { ...disposable, show() { item.shown = true; }, hide() { item.shown = false; } };
      statusBar.push(item);
      return item;
    },
    createQuickPick: () => (picker = {
      ...disposable, activeItems: [], show() {}, onDidTriggerButton() {},
      onDidAccept(listener) { this.accept = listener; }, onDidHide(listener) { this.hide = listener; },
    }),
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

  // The status bar, and the list that it opens.
  const session = (sessionId, status) => ({ host: 'elsewhere', sessionId, title: `Session ${sessionId}`, from: 'demo · elsewhere', status });
  send({ type: 'list', sessions: [session('1', 'waiting'), session('2', 'busy'), session('3', 'busy')] });
  await until(() => statusBar[0].shown);
  assert.deepEqual(buttons(), ['$(bell-dot) Session 1', '$(sync) Session 2', '$(sync) Session 3', '$(hubot)']);
  const { command, arguments: [target] } = statusBar[1].command;
  commands[command](target); // straight to it
  assert.deepEqual(await next('clicked'), { type: 'clicked', host: 'elsewhere', sessionId: '2', title: 'Session 2' });
  commands['beekeeper.sessions']();
  const labels = () => picker.items.map(({ label }) => label);
  assert.deepEqual(labels(), ['Needs you', '$(bell-dot) Session 1', 'Working', '$(sync) Session 2', '$(sync) Session 3']);
  picker.activeItems = [picker.items[4]];
  send({ type: 'list', sessions: [session('3', 'idle')] }); // while it is open
  await until(() => !statusBar[0].shown);
  assert.deepEqual(buttons(), ['$(hubot) +1']); // an idle one has no button
  assert.deepEqual([labels(), picker.activeItems[0].session.sessionId], [['Idle', '$(circle-outline) Session 3'], '3']);
  picker.selectedItems = picker.activeItems;
  picker.accept();
  assert.deepEqual(await next('clicked'), { type: 'clicked', host: 'elsewhere', sessionId: '3', title: 'Session 3' });

  send({ type: 'list', sessions: [...'1234567'].map((id) => ({ ...session(id, 'active'), title: `A rather long title of session ${id}` })) });
  await until(() => statusBar[4].shown);
  assert.equal(buttons()[0], '$(circle-filled) A rather long title…');
  assert.deepEqual([buttons().length, buttons()[5]], [6, '$(hubot) +2']);
});
