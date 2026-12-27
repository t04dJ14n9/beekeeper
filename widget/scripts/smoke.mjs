// Starts the built widget, sends it one card of each kind, and expects it to leave once nobody needs it.
// Not while another widget is running: only one can.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const windows = process.platform === 'win32';
const data = windows ? process.env.LOCALAPPDATA : join(homedir(), 'Library', 'Application Support');
const endpoint = join(data, 'agent-notifier', 'endpoint.json');
const program = windows ? 'agent-notifier-widget.exe' : 'bundle/macos/Beekeeper.app/Contents/MacOS/agent-notifier-widget';
const widget = fileURLToPath(new URL(`../src-tauri/target/release/${program}`, import.meta.url));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(what, condition, seconds) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(100)) if (condition()) return;
  throw new Error(`the widget did not ${what} within ${seconds} seconds`);
}

rmSync(endpoint, { force: true });
let left;
const child = spawn(widget, ['--on-demand'], { stdio: 'inherit' }).on('exit', (code) => (left = code ?? 'by a signal'));
try {
  // The page asks for this file at the very end of its script, so by then all of the page has loaded.
  await until('start', () => existsSync(endpoint) || left !== undefined, 60);
  if (left !== undefined) throw new Error(`the widget left at once: ${left}`);
  const { port, token, version } = JSON.parse(readFileSync(endpoint, 'utf8'));
  // A VS Code window, with the messages that it got.
  const openWindow = () => {
    const window = { open: true, got: [], write: (message) => socket.write(JSON.stringify(message) + '\n') };
    const socket = connect(port, '127.0.0.1').on('error', () => {}).on('close', () => (window.open = false));
    createInterface({ input: socket }).on('error', () => {}).on('line', (line) => window.got.push(JSON.parse(line)));
    window.close = () => socket.end();
    window.has = (type, id) => window.got.some((message) => message.type === type && message.id === id);
    window.write({ type: 'hello', token });
    window.write({ type: 'config', foldAfterSeconds: 10, sound: false, showIcon: false, notifications: 'vscode' });
    return window;
  };
  const window = openWindow();
  const other = openWindow();
  await sleep(500);
  window.write({ type: 'focused', process: 1 });
  const from = { host: 'smoke', sessionId: 's', project: 'demo', title: 'Smoke test' };
  const aged = (sessionId, status, hours) => ({ sessionId, name: sessionId, project: 'demo', status, pid: 1, updatedAt: hours && Date.now() - hours * 3600_000 });
  for (const message of [
    { type: 'sessions', host: 'smoke', sessions: [aged('s', 'busy', 1), aged('4h', 'idle', 4), aged('6h', 'idle', 6), aged('25h', 'idle', 25), aged('long', 'busy', 23), aged('stuck', 'busy', 25), aged('untold', 'idle')] },
    { type: 'finished', ...from, id: '1', text: '# Done\n\n- **12** `tests`\n\n| a | b |\n|---|---|\n| 1 | 2 |' },
    { type: 'permission', ...from, id: '2', tool: 'Bash', detail: 'echo hello' },
    { type: 'question', ...from, id: '3', questions: [{ question: 'Use `main`?', multiSelect: false, options: [{ label: 'Yes' }, { label: 'No' }] }] },
    { type: 'show' },
  ]) window.write(message);
  await until('notify of every card', () => ['1', '2', '3'].every((id) => window.has('notify', id)), 5);
  // One entry for each session, whatever it has, in every window. Its age tells whether it is active, idle or left out.
  const listed = ({ got }) => got.filter(({ type }) => type === 'list').at(-1)?.sessions.map(({ sessionId, status }) => `${sessionId} ${status}`).join();
  await until('list the sessions', () => [window, other].every((w) => listed(w) === 's waiting,long busy,4h active,untold active,6h idle'), 5);
  window.write({ type: 'clicked', ...from, id: '2' });
  await until('open the session of a request', () => window.has('reveal', '2'), 5);
  window.write({ type: 'withdraw', host: 'smoke', id: '3' });
  await until('take back a notification', () => window.has('unnotify') && window.got.at(-1).id === '2', 5); // and tell of the earlier request again
  window.write({ type: 'clicked', ...from, id: '3' });
  await until('open the session of a settled request', () => window.has('reveal'), 5);
  if (other.got.some(({ type }) => type === 'notify')) throw new Error('the widget notified in the wrong window');
  // No window has it: one is asked to open it from tmux, and then the user is told.
  for (const w of [window, other]) w.write({ type: 'sessions', host: 'smoke', sessions: [aged('s', 'busy', 1)] });
  window.write({ type: 'clicked', ...from, id: '3' });
  await sleep(500);
  for (const w of [window, other]) w.write({ type: 'not here', host: 'smoke', sessionId: 's' });
  await until('ask to open it from tmux', () => window.got.at(-1).attach, 5);
  for (const w of [window, other]) w.write({ type: 'not here', host: 'smoke', sessionId: 's' });
  await until('say that it is nowhere', () => window.got.at(-1).type === 'nowhere' || other.got.at(-1).type === 'nowhere', 5);
  await sleep(2000);
  if (!window.open || left !== undefined) throw new Error('the widget did not keep running');
  window.close();
  other.close();
  await until('leave', () => left !== undefined, 30);
  if (left !== 0 || existsSync(endpoint)) throw new Error(`the widget did not leave cleanly: ${left}`);
  console.log(`widget ${version} works`);
} finally {
  child.kill();
}
