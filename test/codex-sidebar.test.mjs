// Exercise the host's actual viewing messages without a VS Code process or a widget.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module, { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

test('only a recent Codex side bar result gets the benefit of the doubt after an editor click', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'beekeeper-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  process.env.HOME = process.env.USERPROFILE = home;
  delete process.env.CLAUDE_CONFIG_DIR;
  const a = '00000000-0000-0000-0000-000000000001';
  const b = '00000000-0000-0000-0000-000000000002';
  const log = path.join(home, 'exthost1', 'openai.chatgpt', 'Codex.log');
  fs.mkdirSync(path.dirname(log), { recursive: true });
  const activity = (id, active, file = log) => fs.appendFileSync(file,
    `2026-12-29 12:05:45.544 [info] [extension-app-server-manager] thread_stream_view_activity_changed active=${active} conversationId=${id} historyAttached=false resumeState=needs_resume\n`);
  activity(a, true); // before activation, possibly from a previous run
  const other = path.join(home, 'exthost2', 'openai.chatgpt', 'Codex.log');
  fs.mkdirSync(path.dirname(other), { recursive: true });
  activity(a, true, other);

  let tick, selection, terminal, focus, last;
  const noop = () => {};
  const group = { tabs: [] };
  const vscode = {
    TabInputCustom: class {}, TabInputWebview: class {}, TextEditorSelectionChangeKind: { Command: 3 },
    commands: { registerCommand: noop, executeCommand: async (_, m) => { if (m.type === 'viewing') last = m; return true; } },
    window: {
      state: { focused: true },
      tabGroups: { activeTabGroup: group, all: [group], onDidChangeTabs: noop, onDidChangeTabGroups: noop },
      onDidChangeTextEditorSelection: (fn) => (selection = fn),
      onDidChangeActiveTerminal: (fn) => (terminal = fn),
      onDidOpenTerminal: noop, onDidChangeWindowState: (fn) => (focus = fn),
    },
  };
  const load = Module._load;
  t.mock.method(Module, '_load', (name, ...args) => name === 'vscode' ? vscode : load(name, ...args));
  t.mock.method(global, 'setInterval', (fn) => (tick = fn));
  const host = createRequire(import.meta.url)('../extension-host/out/extension.js');
  host.activate({ subscriptions: [], logUri: { fsPath: path.join(home, 'exthost1', 't04dj14n9.beekeeper-host') } });
  t.after(() => host.deactivate());
  const agent = (sessionId, app = 'vscode') => fs.writeFileSync(path.join(home, '.beekeeper', 'agents', sessionId + '.json'),
    JSON.stringify({ sessionId, pid: process.pid, cwd: home, agent: 'codex', app, status: 'busy', updatedAt: Date.now() }));
  agent(a);
  agent(b);
  const now = Date.now();
  let clock = now;
  t.mock.method(Date, 'now', () => clock);
  const prompt = (id) => {
    const file = path.join(home, '.beekeeper', 'prompted', id);
    fs.writeFileSync(file, '""');
    clock += 1000;
    fs.utimesSync(file, clock / 1000, clock / 1000);
  };
  const expect = async (ids, shown = ids) => {
    await tick();
    assert.deepEqual({ ids: last.sessionIds, shown: last.shown }, { ids, shown });
  };
  const editor = () => { clock += 1000; selection({ kind: 2 }); };
  prompt(a);
  await expect([a]);
  editor();
  await expect([]); // neither the old log nor another window counts

  activity(a, true);
  prompt(a);
  await expect([a]);
  editor();
  clock += 46_000; // reading the same side bar again produces no VS Code event
  await expect([], [a]); // no popup, still unread
  group.tabs = [{ input: Object.assign(new vscode.TabInputCustom(), { uri: { scheme: 'openai-codex' } }) }];
  await expect([]); // a hidden tab could explain the subscription
  group.tabs = [];
  activity(b, true);
  await expect([]); // ambiguous
  activity(a, false);
  await expect([]); // the thread changed without a prompt
  prompt(b);
  await expect([b]);
  editor();
  await expect([], [b]);
  vscode.window.state.focused = false;
  clock += 1000;
  focus(vscode.window.state);
  await expect([]); // a guess cannot survive losing focus
  vscode.window.state.focused = true;
  await expect([]);
  prompt(b);
  await expect([b]);
  vscode.window.state.focused = false;
  await expect([], [b]); // preserve the previous rule for a confirmed view
  vscode.window.state.focused = true;
  await expect([b]);
  editor();
  await expect([], [b]);
  clock += 61_000;
  fs.utimesSync(log, clock / 1000, clock / 1000);
  await expect([]); // even with a fresh log the prompt is too old
  prompt(b);
  await expect([b]);
  clock += 1000;
  terminal();
  await expect([]);
  prompt(b);
  editor();
  await expect([], [b]);
  fs.utimesSync(log, (clock - 61_000) / 1000, (clock - 61_000) / 1000);
  await expect([]); // stale log
  fs.appendFileSync(log, 'partial');
  fs.utimesSync(log, clock / 1000, clock / 1000);
  await expect([]);
  fs.appendFileSync(log, ' line\n');
  fs.utimesSync(log, clock / 1000, clock / 1000);
  await expect([], [b]);
  fs.truncateSync(log);
  await expect([]);
  activity(b, true);
  fs.utimesSync(log, clock / 1000, clock / 1000);
  await expect([], [b]);
  fs.unlinkSync(log);
  await expect([]);
  activity(b, true);
  fs.appendFileSync(log, 'x'.repeat(256 * 1024) + '\n');
  fs.utimesSync(log, clock / 1000, clock / 1000);
  await expect([]); // skip a gap too large to scan in a poll
  agent(b, 'cli');
  prompt(b);
  await expect([]);
});
