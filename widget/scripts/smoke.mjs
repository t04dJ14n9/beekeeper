// Starts the built widget, sends it one card of each kind, and expects it to leave once nobody needs it.
// Not while another widget is running: only one can.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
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
  let open = true;
  const socket = connect(port, '127.0.0.1').on('error', () => {}).on('close', () => (open = false));
  socket.resume();
  const from = { host: 'smoke', sessionId: 's', project: 'demo', title: 'Smoke test' };
  for (const message of [
    { type: 'hello', token },
    { type: 'config', foldAfterSeconds: 10, sound: false },
    { type: 'sessions', host: 'smoke', sessions: [{ sessionId: 's', name: 'Smoke test', project: 'demo', status: 'busy', pid: 1 }] },
    { type: 'finished', ...from, id: '1', text: '# Done\n\n- **12** `tests`\n\n| a | b |\n|---|---|\n| 1 | 2 |' },
    { type: 'permission', ...from, id: '2', tool: 'Bash', detail: 'echo hello' },
    { type: 'question', ...from, id: '3', questions: [{ question: 'Use `main`?', multiSelect: false, options: [{ label: 'Yes' }, { label: 'No' }] }] },
    { type: 'show' },
  ]) socket.write(JSON.stringify(message) + '\n');
  await sleep(5000);
  if (!open || left !== undefined) throw new Error('the widget did not keep running');
  socket.end();
  await until('leave', () => left !== undefined, 30);
  if (left !== 0 || existsSync(endpoint)) throw new Error(`the widget did not leave cleanly: ${left}`);
  console.log(`widget ${version} works`);
} finally {
  child.kill();
}
