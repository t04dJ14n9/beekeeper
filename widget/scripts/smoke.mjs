// Starts the built widget, sends it one card of each kind, and expects it to leave once nobody needs it.
// Not while another widget is running: only one can.
import assert from 'node:assert/strict';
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
  const openWindow = (folder) => {
    const window = { open: true, got: [], write: (message) => socket.write(JSON.stringify(message) + '\n') };
    const socket = connect(port, '127.0.0.1').on('error', () => {}).on('close', () => (window.open = false));
    createInterface({ input: socket }).on('error', () => {}).on('line', (line) => window.got.push(JSON.parse(line)));
    window.close = () => socket.end();
    window.has = (type, id) => window.got.some((message) => message.type === type && message.id === id);
    window.write({ type: 'hello', token });
    window.write({ type: 'config', foldAfterSeconds: 10, sound: false, showIcon: false, notifications: 'vscode', folder });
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
  // Closed sessions can remain from the last run.
  const listed = ({ got }) => got.filter(({ type }) => type === 'list').at(-1)?.sessions.map(({ sessionId, status }) => `${sessionId} ${status}`).join();
  await until('list the sessions', () => [window, other].every((w) => listed(w).split(',').filter((s) => !s.endsWith(' closed')).join() === 's waiting,long busy,4h active,untold active,6h idle'), 5);
  window.write({ type: 'clicked', ...from, id: '2' });
  await until('open the session of a request', () => window.has('reveal', '2'), 5);
  window.write({ type: 'withdraw', host: 'smoke', id: '3' });
  await until('take back a notification', () => window.has('unnotify') && window.got.at(-1).id === '2', 5); // and tell of the earlier request again
  window.write({ type: 'clicked', ...from, id: '3' });
  await until('open the session of a settled request', () => window.has('reveal'), 5);
  if (other.got.some(({ type }) => type === 'notify')) throw new Error('the widget notified in the wrong window');
  // A window can show several sessions, and none of them notifies.
  window.write({ type: 'viewing', host: 'smoke', sessionId: '4h', sessionIds: ['4h', '6h'] });
  for (const sessionId of ['6h', 'untold']) window.write({ type: 'finished', ...from, sessionId, id: sessionId, text: 'Done' });
  await until('notify of the one out of sight', () => window.has('notify', 'untold'), 5);
  if (window.has('notify', '6h')) throw new Error('the widget notified of a session on screen');
  window.write({ type: 'withdraw', host: 'smoke', id: 'untold' });
  // Nor does one in the window that would show the notification, while another program is in front of it.
  window.write({ type: 'viewing', host: 'smoke', sessionId: null, sessionIds: [], shown: ['5h'] });
  for (const sessionId of ['5h', 'untold2']) window.write({ type: 'finished', ...from, sessionId, id: `${sessionId}-behind`, text: 'Done' });
  await until('notify of the one that no window shows', () => window.has('notify', 'untold2-behind'), 5);
  if (window.has('notify', '5h-behind')) throw new Error('the widget notified in the window that shows the session');
  for (const id of ['5h-behind', 'untold2-behind']) window.write({ type: 'withdraw', host: 'smoke', id });
  window.write({ type: 'viewing', host: 'smoke', sessionId: null, sessionIds: [] });
  // A guessed sidebar suppresses only the completion alert. Its result is still available.
  const state = (id) => window.got.filter((m) => m.type === 'list').at(-1).sessions.find((s) => s.sessionId === id)?.status;
  const log = (id) => window.got.filter((m) => m.sessionId === id && ['notify', 'unnotify'].includes(m.type));
  const withdraw = (id) => window.write({ type: 'withdraw', host: 'smoke', id });
  const chat = { ...from, sessionId: 'sidebar' };
  window.write({ type: 'viewing', host: 'smoke', sessionIds: [], sidebar: 'sidebar' });
  window.write({ type: 'finished', ...chat, id: 'quiet', text: 'Done' });
  await until('keep the guessed result', () => state('sidebar') === 'finished', 5);
  assert.equal(log('sidebar').length, 0);
  window.write({ type: 'permission', ...chat, id: 'ask', tool: 'Review', detail: 'Review changes' });
  await until('notify of a possible sidebar request', () => window.has('notify', 'ask'), 5);
  window.write({ type: 'finished', ...chat, id: 'later', text: 'Done again' });
  window.write({ type: 'viewing', host: 'smoke', sessionIds: [] });
  // Use a second result as a barrier. The pending request keeps its persistent notification.
  window.write({ type: 'finished', ...from, sessionId: 'fresh', id: 'fresh', text: 'Fresh' });
  await until('show another result', () => window.has('notify', 'fresh'), 5);
  assert.deepEqual(log('sidebar').map((m) => m.id), ['ask']);
  withdraw('ask');
  await until('retain the later result', () => state('sidebar') === 'finished', 5);
  withdraw('later');

  // Another reporter can deliver a fast reply just before the focused window reports a switch to Terminal.
  window.write({ type: 'viewing', host: 'smoke', sessionIds: [], sidebar: 'rapid' });
  window.write({ type: 'finished', ...from, sessionId: 'rapid', id: 'rapid', text: 'Fast reply' });
  await until('retain the quiet reply', () => state('rapid') === 'finished', 5);
  assert.equal(log('rapid').length, 0);
  window.write({ type: 'viewing', host: 'smoke', sessionIds: [] });
  await until('notify after a quick switch', () => window.has('notify', 'rapid'), 5);
  assert.deepEqual(log('rapid').map((m) => m.id), ['rapid']);
  withdraw('rapid');
  // A reply still in view after the extra poll stays quiet when the user leaves much later.
  window.write({ type: 'viewing', host: 'smoke', sessionIds: [], sidebar: 'passive' });
  window.write({ type: 'finished', ...from, sessionId: 'passive', id: 'passive', text: 'Still here' });
  await until('keep the visible sidebar result', () => state('passive') === 'finished', 5);
  await sleep(1000);
  window.write({ type: 'viewing', host: 'smoke', sessionIds: [] });
  withdraw('passive');

  // A second reporter connects in the background with a snapshot older than the first window's card.
  const background = openWindow();
  await until('connect a background window', () => background.has('list'), 5);
  assert.equal(log('passive').length, 0);
  background.write({ type: 'open', host: 'smoke', ids: ['1', '2'] });
  background.write({ type: 'finished', ...from, sessionId: 'fresh', id: 'fresh', text: 'Fresh' });
  background.write({ type: 'question', ...from, sessionId: 'handoff', id: 'stay', questions: [] });
  await until('keep the focused destination', () => window.has('notify', 'stay'), 5);
  assert.deepEqual(log('fresh').map((m) => m.id), ['fresh']);
  assert.equal(state('fresh'), 'finished');
  background.write({ type: 'focused', process: 1 });
  background.write({ type: 'question', ...from, sessionId: 'handoff', id: 'move', questions: [] });
  await until('notify the new foreground window', () => background.has('notify', 'move'), 5);
  background.close();
  await until('transfer the unanswered request', () => window.has('notify', 'move'), 5);
  withdraw('stay');
  withdraw('move');
  withdraw('fresh');

  // Waiting without a card: re-arm on leaving, and cancel immediately if the last reporter disconnects.
  const waiting = (id) => ({ type: 'sessions', host: 'smoke', sessions: [aged(id, 'waiting', 1)] });
  window.write({ type: 'viewing', host: 'smoke', sessionIds: ['watch'] });
  window.write(waiting('watch'));
  const transient = openWindow();
  transient.write({ ...waiting('departed'), host: 'gone' });
  await until('report a waiting session', () => state('departed') === 'waiting', 5);
  transient.close();
  await until('close the departing session', () => state('departed') === 'closed', 5);
  await sleep(2200);
  assert.equal(log('departed').length + log('watch').length, 0);
  window.write({ type: 'viewing', host: 'smoke', sessionIds: [] });
  await until('notify after looking away', () => log('watch').length === 1, 5);
  assert.equal(log('watch')[0].type, 'notify');

  // No window has it: one is asked to open it from tmux, and then the user is told.
  for (const w of [window, other]) w.write({ type: 'sessions', host: 'smoke', sessions: [aged('s', 'busy', 1)] });
  window.write({ type: 'clicked', ...from, id: '3' });
  await sleep(500);
  for (const w of [window, other]) w.write({ type: 'not here', host: 'smoke', sessionId: 's' });
  await until('ask to open it from tmux', () => window.got.at(-1).attach, 5);
  for (const w of [window, other]) w.write({ type: 'not here', host: 'smoke', sessionId: 's' });
  await until('say that it is nowhere', () => window.got.at(-1).type === 'nowhere' || other.got.at(-1).type === 'nowhere', 5);
  // A computer whose windows are all closed: a window there is opened again, and then resumes the session.
  const far = { type: 'sessions', host: 'far', sessions: [{ ...aged('f', 'idle', 1), cwd: '/work/demo', entrypoint: 'cli' }] };
  const last = openWindow('vscode-remote://ssh-remote%2Bfar/work');
  last.write(far);
  await until('list a session of another computer', () => listed(window).includes('f active'), 5);
  last.close();
  await until('list it as closed', () => listed(window).includes('f closed'), 5);
  window.write({ type: 'focused', process: 1 });
  window.write({ type: 'clicked', host: 'far', sessionId: 'f', title: 'f' });
  await until('open its folder', () => window.got.some(({ type, cwd, folder }) => type === 'open folder' && cwd === '/work/demo' && folder.endsWith('far/work')), 5);
  const again = openWindow('vscode-remote://ssh-remote%2Bfar/work');
  again.write({ ...far, sessions: [] });
  await until('resume it there', () => again.got.some(({ type, attach, session }) => type === 'reveal' && attach && session.cwd === '/work/demo'), 5);
  again.close();
  await sleep(1000);
  if (!window.open || left !== undefined) throw new Error('the widget did not keep running');
  window.close();
  other.close();
  await until('leave', () => left !== undefined, 30);
  if (left !== 0 || existsSync(endpoint)) throw new Error(`the widget did not leave cleanly: ${left}`);
  console.log(`widget ${version} works`);
} finally {
  child.kill();
}
