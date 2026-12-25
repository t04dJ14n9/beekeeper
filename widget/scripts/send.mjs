// Sends made-up events to a running widget and prints what comes back.
// Usage: node scripts/send.mjs [all | sessions | finished | question | permission | withdraw | '<json>' ...]
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const from = { host: 'build-server', sessionId: 'session-1', project: 'demo' };
const events = {
  finished: { type: 'finished', ...from, title: 'Fix the login test', prompt: 'Run the tests again, and fix <b>whatever</b> still fails', text: 'All 12 tests pass.\n<b>This must show as text.</b>' },
  sessions: { type: 'sessions', host: 'build-server', sessions: [{ sessionId: 'session-1', name: 'Fix the login test', project: 'demo', status: 'idle' }, { sessionId: 'session-2', name: 'Refactor the parser', project: 'demo', status: 'busy' }, { sessionId: 'session-3', name: 'Pick a colour', project: 'site', status: 'waiting' }] },
  question: {
    type: 'question', ...from, title: 'Pick a colour',
    questions: [
      { header: 'Color', question: 'Which color?', multiSelect: false, options: [{ label: 'Red', description: 'Warm' }, { label: 'Green', description: 'Calm' }] },
      { header: 'Sizes', question: 'Which sizes?', multiSelect: true, options: [{ label: 'Small', description: '' }, { label: 'Medium', description: '' }, { label: 'Large', description: '' }] },
    ],
  },
  permission: { type: 'permission', ...from, title: 'Create a file', tool: 'Bash', detail: 'touch a.txt' },
};

const data = process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support') : process.env.LOCALAPPDATA;
const { port, token } = JSON.parse(readFileSync(join(data, 'agent-notifier', 'endpoint.json'), 'utf8'));
const socket = connect(port, '127.0.0.1');
const write = (message) => socket.write(JSON.stringify(message) + '\n');
write({ type: 'hello', token });

let last;
const names = process.argv.slice(2);
for (const name of names.length && names[0] !== 'all' ? names : Object.keys(events)) {
  if (name === 'withdraw') write({ type: 'withdraw', host: from.host, id: last });
  else if (name.startsWith('{')) write(JSON.parse(name));
  else write({ ...events[name], id: (last = randomUUID()) });
}

createInterface({ input: socket }).on('line', (line) => console.log(line));
socket.on('close', () => console.log('widget closed the connection'));
