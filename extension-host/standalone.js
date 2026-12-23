// Started by the widget: reports this PC's sessions, so that plain terminals work without VS Code.
// Usage: node standalone.js <port>, with the token in AGENT_NOTIFIER_TOKEN.
const { execFile } = require('node:child_process');
const net = require('node:net');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { HOST, Reporter, readItems, readSessions } = require('./core.js');

const socket = net.connect(Number(process.argv[2]), '127.0.0.1');
const write = (message) => socket.write(JSON.stringify(message) + '\n') || true;
const reporter = new Reporter(async (message) => write(message));
const stop = () => {
  reporter.close();
  process.exit();
};
socket.on('error', stop).on('close', stop);
write({ type: 'hello', token: process.env.AGENT_NOTIFIER_TOKEN });
write({ type: 'local', host: HOST });
reporter.receive({ type: 'connected' });

createInterface({ input: socket }).on('error', () => {}).on('line', (line) => {
  const message = JSON.parse(line);
  reporter.receive(message);
  if (message.type === 'reveal' && message.host === HOST) reveal(message.sessionId);
});

// The widget may exit once no VS Code window is connected and nothing runs here.
setInterval(() => {
  reporter.tick();
  write({ type: 'hold', hold: readSessions().length + readItems().length > 0 });
}, 500);

function reveal(sessionId) {
  const session = readSessions().find((s) => s.sessionId === sessionId);
  if (!session || process.platform !== 'win32') return;
  execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'focus.ps1'), session.pid, session.name ?? ''], { windowsHide: true });
}
