// Started by the widget: reports this PC's sessions, so that plain terminals work without VS Code.
// Usage: node standalone.js <port>, with the token in AGENT_NOTIFIER_TOKEN.
import net from 'node:net';
import { createInterface } from 'node:readline';
import type { HostMessage, ToWidget } from '../../messages';
import { HOST, Reporter, readItems, readSessions } from './core';

const socket = net.connect(Number(process.argv[2]), '127.0.0.1');
const write = (message: ToWidget) => socket.write(JSON.stringify(message) + '\n') || true;
const reporter = new Reporter(async (message: HostMessage) => write(message));
const stop = () => {
  reporter.close();
  process.exit();
};
socket.on('error', stop).on('close', stop);
write({ type: 'hello', token: process.env.AGENT_NOTIFIER_TOKEN });
write({ type: 'local', host: HOST });
reporter.receive({ type: 'connected' });

createInterface({ input: socket }).on('error', () => {}).on('line', (line) => reporter.receive(JSON.parse(line)));

// The widget may exit once no VS Code window is connected and nothing runs here.
setInterval(() => {
  reporter.tick();
  write({ type: 'hold', hold: readSessions().length + readItems().length > 0 });
}, 500);
