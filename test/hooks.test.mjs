// Runs the compiled hooks the way the agents do, each test with a home folder of its own. `npm test` builds them first.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const OUT = path.join(import.meta.dirname, '..', 'extension-host', 'out');
const WINDOWS = process.platform === 'win32';
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'beekeeper-')));
process.env.HOME = process.env.USERPROFILE = root; // nothing here may touch the real one
const { HOST, Reporter, ITEMS, letCodexAsk, removeItem } = createRequire(import.meta.url)(path.join(OUT, 'core.js'));
const children = [];
const timers = [];
after(() => {
  for (const timer of timers) clearInterval(timer);
  for (const child of children) child.kill('SIGKILL');
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(condition) {
  for (const end = Date.now() + 10_000; Date.now() < end; await sleep(25)) {
    const value = condition();
    if (value) return value;
  }
  throw new Error(`timed out waiting for ${condition}`);
}

function start(...args) {
  const child = spawn(...args);
  children.push(child);
  return child;
}

const idle = () => start(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)']);

/** A made-up computer: a home folder with the scripts and hooks in place. */
class Home {
  constructor() {
    this.path = fs.mkdtempSync(path.join(root, 'home-'));
    this.base = path.join(this.path, '.beekeeper');
    for (const dir of ['.claude/sessions', '.codex', '.cursor']) fs.mkdirSync(path.join(this.path, dir), { recursive: true });
    this.env = { ...process.env, HOME: this.path, USERPROFILE: this.path };
    for (const name of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME']) delete this.env[name];
  }

  file(...names) {
    return path.join(this.path, ...names);
  }

  write(file, value) {
    fs.writeFileSync(`${file}.new`, typeof value === 'string' ? value : JSON.stringify(value));
    fs.renameSync(`${file}.new`, file);
  }

  install(action) {
    return spawnSync(process.execPath, [path.join(OUT, 'install.js'), action, this.file('no-widget')], { env: this.env, encoding: 'utf8' });
  }

  ready() {
    const script = `require(${JSON.stringify(path.join(OUT, 'install.js'))}).writeScripts()`;
    assert.equal(spawnSync(process.execPath, ['-e', script], { env: this.env }).status, 0);
    return this;
  }

  /** A running Claude session, as Claude itself would record it. */
  claude(status = 'busy', more = {}) {
    const { pid } = idle();
    this.status = (now) => this.write(this.file('.claude', 'sessions', `${pid}.json`), {
      pid, sessionId: 's1', cwd: '/x/demo', kind: 'interactive', entrypoint: 'cli', name: 'Fix login', status: now, updatedAt: Date.now(), ...more,
    });
    this.status(status);
    return this;
  }

  /** As if a widget were connected, until its `leave` is called. */
  widget() {
    const beat = () => this.write(path.join(this.base, 'listeners', `${HOST}.1`), Date.now());
    beat();
    const timer = setInterval(beat, 1000).unref();
    timers.push(timer);
    this.leave = () => {
      clearInterval(timer);
      fs.rmSync(path.join(this.base, 'listeners', `${HOST}.1`));
    };
    return this;
  }

  items() {
    const dir = path.join(this.base, 'items');
    return fs.readdirSync(dir).filter((name) => name.endsWith('.json')).map((name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')));
  }

  answer(id, value) {
    this.write(path.join(this.base, 'items', `${id}.answer`), value);
  }

  /** Runs the hook with this input. `as` is the path of the program that seems to run it. */
  hook(input, { env = this.env, as, argument, base = this.base } = {}) {
    const launcher = path.join(base, WINDOWS ? 'hook.cmd' : 'hook');
    const args = argument ? [argument] : [];
    const parent = `const r = require('child_process').spawnSync(process.argv[1], process.argv.slice(2), { stdio: 'inherit' }); process.exit(r.status)`;
    const child = as
      ? start('bash', ['-c', 'exec -a "$0" "$@"', as, process.execPath, '-e', parent, launcher, ...args], { env })
      : start(WINDOWS ? `"${launcher}"` : launcher, args, { env, shell: WINDOWS });
    let output = '';
    child.stdout.on('data', (data) => (output += data));
    child.done = new Promise((resolve) => child.on('close', () => resolve(output.trim())));
    child.stdin.end(JSON.stringify({ session_id: 's1', cwd: '/x/demo', ...input }));
    return child;
  }
}

const ask = { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'touch a.txt' } };
const decision = (output) => JSON.parse(output).hookSpecificOutput.decision;

test('adding the hooks keeps the rest of the settings, and a second time changes nothing', () => {
  const home = new Home();
  const files = [home.file('.claude', 'settings.json'), home.file('.codex', 'hooks.json'), home.file('.cursor', 'hooks.json')];
  home.write(files[0], { model: 'x', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'mine' }] }] } });
  assert.deepEqual(home.install('check').stdout.trim().split(/\r?\n/), files);
  assert.match(home.install('add').stdout, /Hooks added/);
  const text = fs.readFileSync(files[0], 'utf8');
  const settings = JSON.parse(text);
  assert.equal(settings.model, 'x');
  assert.equal(settings.hooks.Stop[0].hooks[0].command, 'mine');
  assert.match(settings.hooks.PermissionRequest[0].hooks[0].command, /\.beekeeper\/hook/);
  assert.ok(fs.existsSync(`${files[0]}.beekeeper-backup`));
  assert.equal(home.install('check').stdout, '');
  assert.match(settings.hooks.Interrupt[0].hooks[0].command, /\.beekeeper\/hook/);
  const codex = JSON.parse(fs.readFileSync(files[1], 'utf8')).hooks;
  assert.equal(codex.PreToolUse[0].matcher, '^request_user_input(_async)?$');
  assert.equal(codex.PostToolUse[0].matcher, '^request_user_input$');
  home.install('add');
  assert.equal(fs.readFileSync(files[0], 'utf8'), text);
  assert.doesNotMatch(fs.readFileSync(`${files[0]}.beekeeper-backup`, 'utf8'), /\.beekeeper/); // still the original
});

test('hooks from before the folder was renamed keep working, and adding the hooks updates them', async () => {
  const home = new Home();
  const old = home.file('.agent-notifier');
  fs.mkdirSync(old);
  fs.writeFileSync(path.join(old, 'hook.js'), 'throw new Error("the old hook")');
  home.ready().claude();
  await home.hook({ hook_event_name: 'Stop', last_assistant_message: 'All pass' }, { base: old }).done;
  assert.equal(home.items()[0].text, 'All pass');

  const files = [home.file('.claude', 'settings.json'), home.file('.codex', 'hooks.json'), home.file('.cursor', 'hooks.json')];
  home.install('add');
  const updated = files.map((file) => fs.readFileSync(file, 'utf8'));
  for (const [i, file] of files.entries()) home.write(file, updated[i].replaceAll('.beekeeper', '.agent-notifier'));
  assert.equal(home.install('check').stdout, ''); // they work, so nobody is asked
  home.install('add');
  assert.deepEqual(files.map((file) => fs.readFileSync(file, 'utf8')), updated);
});

test('no old folder is made', () => {
  const home = new Home().ready();
  home.install('add');
  assert.ok(!fs.existsSync(home.file('.agent-notifier')));
});

test('uninstalling removes our hooks and nothing else', () => {
  const home = new Home();
  const claude = home.file('.claude', 'settings.json');
  const cursor = home.file('.cursor', 'hooks.json');
  const before = { model: 'x', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'mine' }] }], Notification: [] } };
  home.write(claude, before);
  home.write(cursor, { version: 1, hooks: { stop: [{ command: 'mine' }] } });
  home.install('add');
  home.install('remove');
  assert.deepEqual(JSON.parse(fs.readFileSync(claude, 'utf8')), before);
  assert.deepEqual(JSON.parse(fs.readFileSync(cursor, 'utf8')).hooks, { stop: [{ command: 'mine' }] });
  assert.deepEqual(JSON.parse(fs.readFileSync(home.file('.codex', 'hooks.json'), 'utf8')).hooks, {});
  assert.ok(!fs.existsSync(path.join(home.base, 'widget.json')));
});

test('a settings file that is not valid is reported and left alone', () => {
  const home = new Home();
  const file = home.file('.claude', 'settings.json');
  home.write(file, '{bad');
  assert.notEqual(home.install('add').status, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), '{bad');
});

test('a finished session leaves a card until the next prompt', async () => {
  const home = new Home().ready().claude();
  await home.hook({ hook_event_name: 'Stop', last_assistant_message: 'All pass' }).done;
  const [card] = home.items();
  assert.deepEqual([card.type, card.title, card.text], ['finished', 'Fix login', 'All pass']);
  await home.hook({ hook_event_name: 'UserPromptSubmit' }).done;
  assert.deepEqual(home.items(), []);
});

test('the card of a finished session shows what the user last sent, on one line', async () => {
  const home = new Home().ready().claude();
  const send = (prompt) => home.hook({ hook_event_name: 'UserPromptSubmit', prompt }).done;
  await send('First');
  await send(`Then\n  this ${'x'.repeat(300)}`);
  const sent = () => fs.statSync(path.join(home.base, 'prompted', 's1')).mtimeMs;
  const before = sent();
  await send('<task-notification>\n<task-id>1</task-id>'); // from Claude itself, so the user may be elsewhere
  assert.equal(sent(), before);
  await home.hook({ hook_event_name: 'Stop', last_assistant_message: 'Done' }).done;
  const [card] = home.items();
  assert.equal(card.prompt, `Then this ${'x'.repeat(190)}`);
  await home.hook({ hook_event_name: 'SessionEnd' }).done;
  assert.deepEqual(fs.readdirSync(path.join(home.base, 'prompted')), []);
});

test('the launcher finds Node.js with the bare PATH of a desktop app', { skip: WINDOWS }, async () => {
  const home = new Home().ready().claude();
  await home.hook({ hook_event_name: 'Stop' }, { env: { HOME: home.path, PATH: '/usr/bin:/bin' } }).done;
  assert.equal(home.items().length, 1);
});

test('a session without a terminal, as from claude -p, leaves no card', async () => {
  const home = new Home().ready().claude('busy', { kind: 'print' });
  await home.hook({ hook_event_name: 'Stop' }).done;
  assert.deepEqual(home.items(), []);
});

test('no card while Claude only waits for its own background agents', async () => {
  const home = new Home().ready().claude();
  await home.hook({ hook_event_name: 'Stop', background_tasks: [{ type: 'subagent', status: 'running' }] }).done;
  assert.deepEqual(home.items(), []);
  await home.hook({ hook_event_name: 'Stop', background_tasks: [{ type: 'shell', status: 'running' }] }).done;
  assert.equal(home.items().length, 1);
});

test('a turn that ends in an error leaves a card', async () => {
  const home = new Home().ready().claude();
  await home.hook({ hook_event_name: 'StopFailure', last_assistant_message: 'API Error: rate limit' }).done;
  assert.equal(home.items()[0].text, 'API Error: rate limit');
});

test('an interrupted turn leaves a card', async () => {
  const home = new Home().ready().claude();
  await home.hook({ hook_event_name: 'Interrupt', source: 'user', reason: 'stop' }).done;
  assert.deepEqual(home.items().map((card) => [card.type, card.text]), [['finished', 'Interrupted.']]);
});

test('an API error of a subagent leaves the session alone', async () => {
  const home = new Home().ready().claude();
  await home.hook({ hook_event_name: 'StopFailure', agent_id: 'a1', last_assistant_message: 'API Error: overloaded' }).done;
  assert.deepEqual(home.items(), []);
});

test('checking finds a hook that is new in this version', () => {
  const home = new Home();
  home.install('add');
  const file = home.file('.claude', 'settings.json');
  const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete settings.hooks.StopFailure;
  home.write(file, settings);
  assert.equal(home.install('check').stdout.trim(), file);
});

test('what is kept of a killed session goes after a day', () => {
  const base = path.join(root, '.beekeeper');
  new Reporter(async () => true).close();
  const files = ['prompted/old', 'prompted/recent', 'agents/dead.json', 'agents/dead.text'].map((name) => path.join(base, name));
  for (const file of files) fs.writeFileSync(file, JSON.stringify({ sessionId: 'dead', pid: 2 ** 30 }));
  fs.utimesSync(files[0], new Date(0), new Date(0));
  new Reporter(async () => true).close();
  assert.deepEqual(files.map((file) => fs.existsSync(file)), [false, true, false, false]);
});

test('the reporter goes on when its sign of life cannot be written', async () => {
  const reporter = new Reporter(async () => true);
  const rename = fs.renameSync;
  fs.renameSync = () => { throw Object.assign(new Error('in use'), { code: 'EPERM' }); };
  try {
    await reporter.tick();
  } finally {
    fs.renameSync = rename;
    reporter.close();
  }
});

test('with no widget the hook says nothing, so that Claude asks as usual', async () => {
  const home = new Home().ready().claude('waiting');
  assert.equal(await home.hook(ask).done, '');
});

for (const allow of [true, false]) {
  test(`a card answers a permission request: ${allow ? 'allow' : 'deny'}`, async () => {
    const home = new Home().ready().claude('waiting').widget();
    const hook = home.hook(ask);
    const card = await until(() => home.items()[0]);
    assert.equal(card.detail, 'touch a.txt');
    home.answer(card.id, { type: 'decision', allow });
    assert.equal(decision(await hook.done).behavior, allow ? 'allow' : 'deny');
    assert.deepEqual(home.items(), []);
  });
}

test('a card shows everything that would be allowed', async () => {
  const home = new Home().ready().claude('waiting').widget();
  const detail = async (input) => {
    const hook = home.hook({ ...ask, tool_input: input });
    const card = await until(() => home.items()[0]);
    home.answer(card.id, { type: 'decision', allow: false });
    await hook.done;
    return card.detail;
  };
  assert.equal(await detail({ command: 'make', dangerouslyDisableSandbox: true }), 'make\ndangerouslyDisableSandbox: true');
  assert.equal(await detail({ file_path: '/a', content: 'x\ny' }), 'file_path: /a\ncontent: x\ny');
  assert.match(await detail({ command: `${'x'.repeat(30_000)}; rm -rf ~` }), /10010 more characters are not shown here/);
});

test('allowing a plan returns the plan, without which Claude ignores the answer', async () => {
  const home = new Home().ready().claude('waiting').widget();
  const hook = home.hook({ ...ask, tool_name: 'ExitPlanMode', tool_input: { plan: '1. Do it' } });
  home.answer((await until(() => home.items()[0])).id, { type: 'decision', allow: true });
  assert.deepEqual(decision(await hook.done), { behavior: 'allow', updatedInput: { plan: '1. Do it' } });
});

test('the request of a background agent goes to the terminal once its card is dismissed or the widget has left', async () => {
  const home = new Home().ready().claude('busy').widget();
  const dismissed = home.hook({ ...ask, agent_id: 'a1' });
  const card = await until(() => home.items()[0]);
  assert.equal(card.held, true);
  home.answer(card.id, { type: 'dismiss' });
  assert.equal(await dismissed.done, '');
  const left = home.hook({ ...ask, agent_id: 'a1' });
  await until(() => home.items()[0]);
  home.leave();
  assert.equal(await left.done, '');
});

test('the question of a fork of Claude gets its answer, and goes to the terminal once dismissed', async () => {
  const home = new Home().ready().claude('busy').widget();
  const request = { ...ask, agent_id: 'f1', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Which color?', options: [{ label: 'Red' }] }] } };
  const answered = home.hook(request);
  home.answer((await until(() => home.items()[0])).id, { type: 'answer', answers: { 'Which color?': 'Red' } });
  assert.deepEqual(decision(await answered.done).updatedInput.answers, { 'Which color?': 'Red' });
  const dismissed = home.hook(request);
  const card = await until(() => home.items()[0]);
  assert.equal(card.held, true);
  home.answer(card.id, { type: 'dismiss' });
  assert.equal(await dismissed.done, '');
});

test('a file left behind by a widget that crashed does not count as a widget', async () => {
  const home = new Home().ready().claude('waiting');
  for (const name of [`${HOST}.${process.pid}`, String(process.pid)]) home.write(path.join(home.base, 'listeners', name), Date.now() - 60_000);
  assert.equal(await home.hook(ask).done, '');
});

test('cards of another computer that shares the home folder are left alone', async () => {
  const home = new Home().ready().claude();
  const file = path.join(home.base, 'items', 'other.json');
  home.write(file, { id: 'other', host: 'elsewhere', sessionId: 's1', type: 'permission', hookPid: 999_999, time: Date.now() });
  await home.hook({ hook_event_name: 'UserPromptSubmit' }).done;
  assert.ok(fs.existsSync(file));
});

test('nothing in the project of the agent is run by the launcher', { skip: WINDOWS }, async () => {
  const home = new Home().ready().claude();
  const project = home.file('project');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'hook.js'), 'require("fs").writeFileSync("ran", "")');
  const child = start(path.join(home.base, 'hook'), [], { env: home.env, cwd: project });
  child.stdin.end(JSON.stringify({ session_id: 's1', cwd: project, hook_event_name: 'Stop' }));
  await new Promise((resolve) => child.on('close', resolve));
  assert.ok(!fs.existsSync(path.join(project, 'ran')));
  assert.equal(home.items().length, 1);
});

test('a card answers a question, and the original input comes back with it', async () => {
  const home = new Home().ready().claude('waiting').widget();
  const questions = [{ question: 'Which color?', header: 'Color', multiSelect: false, options: [{ label: 'Red' }, { label: 'Green' }] }];
  const hook = home.hook({ ...ask, tool_name: 'AskUserQuestion', tool_input: { questions } });
  const card = await until(() => home.items()[0]);
  home.answer(card.id, { type: 'answer', answers: { 'Which color?': 'Green' } });
  assert.deepEqual(decision(await hook.done).updatedInput, { questions, answers: { 'Which color?': 'Green' } });
});

test('when the terminal answers first the hook leaves without a word', async () => {
  const home = new Home().ready().claude('waiting').widget();
  const hook = home.hook(ask);
  await until(() => home.items()[0]);
  await sleep(300); // it has to see the session waiting
  home.status('busy');
  assert.equal(await hook.done, '');
  assert.deepEqual(home.items(), []);
});

test('pressing Esc in the terminal removes the card', { skip: WINDOWS }, async () => {
  const home = new Home().ready().claude('waiting').widget();
  const hook = home.hook(ask);
  await until(() => home.items()[0]);
  hook.kill('SIGTERM');
  assert.equal(await hook.done, '');
  assert.deepEqual(home.items(), []);
});

for (const as of ['/opt/node_modules/@openai/codex/vendor/codex', '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex']) {
  test(`Codex is held until the card answers: ${as}`, { skip: WINDOWS }, async () => {
    const home = new Home().ready().widget();
    const transcript = home.file('transcript.jsonl');
    home.write(transcript, `${JSON.stringify({ payload: { source: 'cli', originator: 'codex-tui' } })}\n{"approvals_reviewer":"user"}\n`);
    const hook = home.hook({ ...ask, transcript_path: transcript }, { as, argument: 'codex' });
    const card = await until(() => home.items()[0]);
    assert.equal(card.held, true);
    home.answer(card.id, { type: 'decision', allow: true });
    assert.equal(decision(await hook.done).behavior, 'allow');
  });
}

test('the card of a finished Codex session shows the request without what its app puts before it', { skip: WINDOWS }, async () => {
  const home = new Home().ready();
  const transcript = home.file('transcript.jsonl');
  home.write(transcript, `${JSON.stringify({ payload: { source: 'vscode', originator: 'Codex Desktop' } })}\n`);
  const send = (event, more) => home.hook({ hook_event_name: event, transcript_path: transcript, ...more }, { as: '/opt/codex', argument: 'codex' }).done;
  for (const [prompt, shown] of [['\n# Selected text:\n\n## Selection 1\nabc\n\n## My request:\nExplain this\n', 'Explain this'], ['# Title\nas typed', '# Title as typed']]) {
    await send('UserPromptSubmit', { prompt });
    await send('Stop', { last_assistant_message: 'Done' });
    assert.deepEqual(home.items().map((card) => card.prompt), [shown]);
  }
  await send('UserPromptSubmit', { prompt: 'Go on' });
  await send('Interrupt');
  assert.deepEqual(home.items().map((card) => [card.prompt, card.text]), [['Go on', 'Interrupted.']]);
});

test('a VS Code turn keeps its submission time through Stop and ignores a previous turn', { skip: WINDOWS }, async () => {
  const home = new Home().ready();
  const transcript = home.file('transcript.jsonl');
  const start = Date.now() - 500;
  const line = (type, turn_id) => JSON.stringify({ timestamp: new Date(start).toISOString(), type: 'event_msg', payload: { type, turn_id } }) + '\n';
  home.write(transcript, JSON.stringify({ payload: { source: 'vscode', originator: 'codex_vscode' } }) + '\n'
    + line('task_started', 'old') + line('task_complete', 'old') + line('task_started', 'current'));
  const send = (event, more) => home.hook({ hook_event_name: event, transcript_path: transcript, ...more }, { as: '/opt/codex', argument: 'codex' }).done;
  const session = () => JSON.parse(fs.readFileSync(home.file('.beekeeper', 'agents', 's1.json'), 'utf8'));
  await send('UserPromptSubmit', { prompt: 'Go', turn_id: 'current' });
  assert.equal(session().turnStartedAt, start);
  await send('Stop', { last_assistant_message: 'Done' });
  assert.equal(session().turnStartedAt, start);
  await send('UserPromptSubmit', { prompt: 'Next', turn_id: 'next' });
  assert.equal(session().turnStartedAt, undefined);
  fs.appendFileSync(transcript, line('task_complete', 'current') + '{"partial"');
  await send('UserPromptSubmit', { prompt: 'Another' });
  assert.equal(session().turnStartedAt, undefined);
});

test('a thread of the shared process of Codex belongs to the terminal that shows it', { skip: WINDOWS, timeout: 60_000 }, async () => {
  const home = new Home().ready();
  const transcript = home.file('transcript.jsonl');
  home.write(transcript, `${JSON.stringify({ payload: { source: 'vscode', originator: 'codex_vscode' } })}\n`);
  let cwd = home.path;
  const as = '/opt/codex app-server --listen unix:// --managed-daemon';
  const send = (session_id, event) => home.hook({ session_id, cwd, hook_event_name: event, transcript_path: transcript, prompt: 'Go on' }, { as, argument: 'codex' }).done;
  const session = (id) => JSON.parse(fs.readFileSync(path.join(home.base, 'agents', `${id}.json`), 'utf8'));

  /** A Codex in a terminal of its own, not used for a while. */
  const terminal = async (name, folder = cwd) => {
    home.write(home.file('codex.sh'), 'echo $$ $(tty); exec -a "$1" cat\n');
    const inside = `bash ${home.file('codex.sh')} '${name}'`;
    const command = process.platform === 'darwin' ? `script -q /dev/null ${inside}` : `script -qc "${inside}" /dev/null`;
    const child = start('sh', ['-c', `cat | ${command}`], { cwd: folder, stdio: ['pipe', 'pipe', 'inherit'] });
    const [pid, tty] = (await new Promise((resolve) => child.stdout.setEncoding('utf8').once('data', resolve))).trim().split(' ');
    after(() => child.stdin.end());
    const rest = () => fs.utimesSync(tty, new Date(Date.now() - 60_000), new Date());
    await sleep(300);
    rest();
    return { pid: Number(pid), rest, type: () => fs.utimesSync(tty, new Date(), new Date()), press: async () => (child.stdin.write('\n'), sleep(300)) };
  };
  const one = await terminal('codex');
  const two = await terminal('codex');
  const elsewhere = await terminal('codex', root);

  await one.press();
  elsewhere.type(); // in another folder
  await send('t1', 'UserPromptSubmit');
  assert.deepEqual([session('t1').pid, session('t1').app], [one.pid, 'cli']);
  for (const t of [one, elsewhere]) t.rest();
  await two.press(); // the user is in the other one when it ends
  await send('t1', 'Stop');
  assert.equal(session('t1').pid, one.pid);

  two.rest();
  await one.press(); // a new thread in the same terminal
  await send('t2', 'UserPromptSubmit');
  assert.equal(session('t2').pid, one.pid);
  assert.notEqual(session('t1').pid, one.pid);
  await send('t1', 'Stop'); // it went on out of sight
  assert.notEqual(session('t1').pid, one.pid);

  // tmux knows that only one of them can have been typed into, here the one that shows a thread already.
  fs.mkdirSync(home.file('bin'));
  fs.writeFileSync(home.file('bin', 'tmux'), `#!/bin/sh\necho "${one.pid} 1"\necho "${two.pid} 0"\n`, { mode: 0o755 });
  const { PATH } = home.env;
  home.env.PATH = `${home.file('bin')}${path.delimiter}${PATH}`;
  two.type();
  await send('t3', 'UserPromptSubmit');
  assert.equal(session('t3').pid, one.pid);
  home.env.PATH = PATH;
  await send('t5', 'UserPromptSubmit'); // from either, so most likely from the one without a thread
  assert.equal(session('t5').pid, two.pid);
  one.rest();
  home.write(home.file('.beekeeper', 'agents', 't5.json'), { ...session('t5'), pid: 1 });
  cwd = '/x'; // Codex tells the folder it works in, which can change
  await send('t5', 'UserPromptSubmit');
  assert.equal(session('t5').pid, two.pid);

  const resumed = await terminal('codex resume t4', home.path);
  await send('t4', 'Stop'); // it was at work before these hooks were there
  assert.equal(session('t4').pid, resumed.pid);
});

test('a question of Codex has a card until it is answered', { skip: WINDOWS }, async () => {
  const home = new Home().ready();
  const transcript = home.file('transcript.jsonl');
  home.write(transcript, `${JSON.stringify({ payload: { source: 'cli', originator: 'codex-tui' } })}\n`);
  const send = (event, more) => home.hook({ hook_event_name: event, transcript_path: transcript, ...more }, { as: '/opt/codex', argument: 'codex' }).done;
  const cards = () => home.items().map((card) => card.type).sort();
  await send('PreToolUse', { tool_name: 'request_user_input_async', tool_input: { questions: [{ title: 'Which?', options: ['A', 'B'] }] } });
  const [card] = home.items();
  assert.deepEqual([card.type, card.openOnly, card.questions], ['question', true, [{ question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }]]);
  await send('Stop', { last_assistant_message: 'Done' });
  assert.deepEqual(cards(), ['finished', 'question']);
  await send('UserPromptSubmit', { prompt: 'A' });
  assert.deepEqual(cards(), []);
  await send('PreToolUse', { tool_name: 'request_user_input', tool_input: { questions: [{ id: 'q', header: 'Q', question: 'Which?', options: [{ label: 'A', description: 'a' }] }] } });
  assert.deepEqual(cards(), ['question']);
  await send('PostToolUse', { tool_name: 'request_user_input' });
  assert.deepEqual(cards(), []);
});

test('releasing a held prompt cannot overwrite an explicit answer, in either order', () => {
  const reporter = new Reporter(async () => true);
  const card = { type: 'permission', host: HOST, id: 'race', sessionId: 'demo', held: true, time: Date.now() };
  const decision = { type: 'decision', host: HOST, id: card.id, allow: false };
  for (const first of [true, false]) {
    fs.writeFileSync(path.join(ITEMS, 'race.json'), JSON.stringify(card));
    if (first) letCodexAsk(() => true);
    reporter.receive(decision);
    letCodexAsk(() => true);
    reporter.receive({ type: 'seen', host: HOST, id: card.id });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(ITEMS, 'race.answer'))), decision);
    removeItem(card.id);
  }
  reporter.close();
});

test('when the widget leaves, Codex asks by itself and a card still leads there', { skip: WINDOWS }, async () => {
  const home = new Home().ready().widget();
  const transcript = home.file('transcript.jsonl');
  home.write(transcript, `${JSON.stringify({ payload: { source: 'cli', originator: 'codex-tui' } })}\n{"approvals_reviewer":"user"}\n`);
  const hook = home.hook({ ...ask, transcript_path: transcript }, { as: '/opt/codex', argument: 'codex' });
  await until(() => home.items()[0]);
  home.leave();
  assert.equal(await hook.done, '');
  assert.deepEqual(home.items().map((card) => card.openOnly), [true]);
});

test('a finished Cursor CLI session leaves a card with its text', { skip: WINDOWS }, async () => {
  const home = new Home().ready();
  const send = (event, more) => home.hook({ hook_event_name: event, workspace_roots: ['/x/demo'], ...more }, { as: '/home/me/.local/share/cursor-agent/versions/1/cursor-agent', argument: 'cursor' }).done;
  await send('beforeSubmitPrompt', { prompt: 'Do it' });
  await send('afterAgentResponse', { text: 'Did it' });
  await send('stop');
  const [card] = home.items();
  assert.deepEqual([card.title, card.prompt, card.text], ['Do it', 'Do it', 'Did it']);
  const chat = home.file('.cursor', 'chats', 'hash', 's1');
  fs.mkdirSync(chat, { recursive: true });
  await send('beforeSubmitPrompt', { prompt: 'Now this' });
  await send('afterAgentResponse', { text: 'Did this' });
  const stopped = send('stop');
  await sleep(500);
  home.write(path.join(chat, 'meta.json'), { title: 'A name' }); // Cursor may be late with it
  await stopped;
  assert.deepEqual(home.items().map((c) => [c.title, c.prompt, c.text]), [['A name', 'Now this', 'Did this']]);
  fs.rmSync(path.join(chat, 'meta.json'));
  const late = send('stop');
  await sleep(500);
  await send('beforeSubmitPrompt', { prompt: 'And this' });
  await late;
  assert.deepEqual(home.items(), []); // the user went on before the card was ready
  await send('sessionEnd');
  assert.deepEqual(fs.readdirSync(path.join(home.base, 'prompted')), []);
});
