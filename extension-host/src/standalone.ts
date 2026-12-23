// Started by the widget: reports this PC's sessions, so that plain terminals work without VS Code.
// Usage: node standalone.js <port>, with the token in AGENT_NOTIFIER_TOKEN.
import net from 'node:net';
import { createInterface } from 'node:readline';
import type { HostMessage, ToHost, ToWidget } from '../../messages';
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

createInterface({ input: socket }).on('error', () => {}).on('line', (line) => {
  const message: ToHost = JSON.parse(line);
  reporter.receive(message);
  if (message.type === 'reveal' && message.host === HOST) write({ type: 'not here', host: HOST, sessionId: message.sessionId }); // it has no windows
});

// The widget may exit once no VS Code window is connected and nothing runs here.
setInterval(() => {
  reporter.tick().catch(() => {}); // again in half a second
  write({ type: 'hold', hold: readSessions().length + readItems().length > 0 });
}, 500);
