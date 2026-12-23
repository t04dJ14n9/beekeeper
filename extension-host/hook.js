// Claude Code runs this for Stop, UserPromptSubmit, SessionEnd and PermissionRequest.
// Codex runs it with the argument `codex`, and also for SessionStart and Interrupt.
// Whatever goes wrong, it prints nothing, and the agent asks as usual.
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const core = require('./core.js');

const APPS = { 'codex-tui': 'cli', codex_vscode: 'vscode', 'Codex Desktop': 'desktop' };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  core.prepare();
  if (process.argv[2] === 'codex') return codex(input);
  const sessionId = input.session_id;
  const session = () => core.readSessions().find((s) => s.sessionId === sessionId);
  const project = path.basename(input.cwd);
  const item = { id: randomUUID(), host: core.HOST, sessionId, project, time: Date.now() };
  const save = (more) => core.writeAtomically(path.join(core.ITEMS, `${item.id}.json`), { ...item, ...more });

  if (input.hook_event_name !== 'PermissionRequest') {
    core.removeFinished(sessionId);
    const prompted = path.join(core.PROMPTED, path.basename(sessionId));
    if (input.hook_event_name === 'UserPromptSubmit') fs.writeFileSync(prompted, '');
    if (input.hook_event_name === 'SessionEnd') fs.rmSync(prompted, { force: true });
    if (input.hook_event_name === 'Stop' && session()) {
      save({ type: 'finished', title: session().name ?? project, text: input.last_assistant_message ?? '' });
      startWidget();
    }
    return;
  }

  if (!session() || (!someoneListens() && !startWidget())) return;
  const { tool_name: tool, tool_input: toolInput } = input;
  const title = session().name ?? project;
  const isQuestion = tool === 'AskUserQuestion';
  const detail = toolInput.command ?? toolInput.plan ?? toolInput.file_path ?? JSON.stringify(toolInput, null, 1);
  save({ hookPid: process.pid, title, ...(isQuestion ? { type: 'question', questions: toolInput.questions } : { type: 'permission', tool, detail }) });
  process.on('exit', () => core.removeItem(item.id));
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => process.exit());

  // Claude does not tell the hook when the terminal answers first, but its session stops waiting.
  for (let wasWaiting = false; ; await sleep(100)) {
    const answer = core.readJson(path.join(core.ITEMS, `${item.id}.answer`));
    if (answer) {
      const decision = answer.type === 'answer'
        ? { behavior: 'allow', updatedInput: { ...toolInput, answers: answer.answers } }
        : answer.allow ? { behavior: 'allow' } : { behavior: 'deny', message: 'The user denied this in Agent Notifier.' };
      console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } }));
      return;
    }
    const status = session()?.status;
    if (!status || (wasWaiting && status !== 'waiting')) return;
    wasWaiting ||= status === 'waiting';
  }
}

async function codex(input) {
  const { session_id: sessionId, hook_event_name: event, transcript_path: transcript, cwd } = input;
  const file = path.join(core.CODEX, `${path.basename(sessionId)}.json`);
  const clear = () => {
    for (const item of core.readItems()) if (item.sessionId === sessionId) core.removeItem(item.id);
  };
  if (event === 'SessionEnd') {
    clear();
    fs.rmSync(file, { force: true });
    return;
  }
  const log = fs.readFileSync(transcript, 'utf8');
  const { source, originator } = JSON.parse(log.slice(0, log.indexOf('\n'))).payload;
  const app = APPS[originator];
  if (!app || typeof source !== 'string') return; // started by another program or another agent

  const old = core.readJson(file);
  const session = {
    ...old, sessionId, cwd, app, agent: 'codex', updatedAt: Date.now(),
    pid: event !== 'SessionStart' && old && core.alive(old.pid) ? old.pid : await codexPid(),
    name: threadName(sessionId) ?? old?.name ?? input.prompt?.trim().split('\n')[0].slice(0, 60),
    status: { UserPromptSubmit: 'busy', PermissionRequest: 'busy' }[event] ?? 'idle',
  };
  if (!session.pid) return;
  core.writeAtomically(file, session);

  const project = path.basename(cwd);
  const item = { id: randomUUID(), host: core.HOST, sessionId, project, agent: 'codex', title: session.name ?? project, time: Date.now() };
  const save = (value) => core.writeAtomically(path.join(core.ITEMS, `${value.id}.json`), value);
  if (event !== 'PermissionRequest') {
    clear();
    if (event === 'UserPromptSubmit') fs.writeFileSync(path.join(core.PROMPTED, path.basename(sessionId)), '');
    if (event === 'Stop') {
      save({ ...item, type: 'finished', text: input.last_assistant_message ?? '' });
      startWidget();
    }
    return;
  }

  // With automatic review nobody is asked.
  const reviewer = log.slice(log.lastIndexOf('"approvals_reviewer":"')).split('"')[3];
  if (reviewer !== 'user' || (!someoneListens() && !startWidget())) return;
  const { tool_name: tool, tool_input: toolInput } = input;
  const detail = [toolInput.command ?? JSON.stringify(toolInput, null, 1), toolInput.description].filter(Boolean).join('\n\n');
  const request = { ...item, type: 'permission', tool, detail };
  // Once this hook ends, Codex asks. The card then only leads there, until Codex moves on.
  const onlyOpen = () => save({ ...request, id: randomUUID(), openOnly: true, transcript, size: core.fileSize(transcript) });
  if (app === 'desktop') return onlyOpen(); // no way to tell when the user is looking at it

  save({ ...request, held: true, hookPid: process.pid });
  process.on('exit', () => core.removeItem(item.id));
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => process.exit());
  const started = Date.now();
  // A widget that was just started needs a moment to connect.
  while (someoneListens() || Date.now() - started < 10_000) {
    const answer = core.readJson(path.join(core.ITEMS, `${item.id}.answer`));
    if (answer?.type === 'decision') {
      const decision = answer.allow ? { behavior: 'allow' } : { behavior: 'deny', message: 'The user denied this in Agent Notifier.' };
      console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } }));
    }
    if (answer?.type === 'seen') onlyOpen();
    if (answer) return;
    await sleep(100);
  }
}

async function codexPid() {
  const table = await core.processes();
  return core.climb(process.ppid, table).find((pid) => /^codex(\.exe)?$/.test(table.get(pid)?.name));
}

/** The name Codex gave the thread. It has none until the first answer. */
function threadName(id) {
  const file = path.join(process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex'), 'session_index.jsonl');
  if (!fs.existsSync(file)) return undefined;
  const line = fs.readFileSync(file, 'utf8').split('\n').findLast((l) => l.includes(id));
  return line && JSON.parse(line).thread_name;
}

function someoneListens() {
  return core.list(core.LISTENERS).some((pid) => core.alive(Number(pid)));
}

/** On the user's own PC, sessions in a plain terminal need the widget even with no VS Code open. */
function startWidget() {
  if (someoneListens()) return true;
  const widget = core.readJson(path.join(core.BASE, 'widget.json'))?.path; // written by the local extension
  if (!widget || !fs.existsSync(widget)) return false;
  spawn(widget, { detached: true, stdio: 'ignore' }).unref();
  return true;
}

main().then(() => process.exit(0), () => process.exit(0));
