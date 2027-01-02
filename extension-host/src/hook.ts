// Claude Code runs this for Stop, StopFailure, Interrupt, UserPromptSubmit, SessionEnd and PermissionRequest.
// Codex runs it with the argument `codex`, and also for SessionStart, but has no StopFailure.
// Cursor's CLI runs it with the argument `cursor`, for its own events.
// Whatever goes wrong, it prints nothing, and the agent asks as usual.
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Question } from '../../messages';
import * as core from './core';
import type { Item, Session } from './core';

const run = promisify(execFile);
delete process.env.ELECTRON_RUN_AS_NODE; // set by the launcher, and not meant for the widget

const APPS: Record<string, string> = { 'codex-tui': 'cli', codex_vscode: 'vscode', 'Codex Desktop': 'desktop' };

/** What the agents write to the hook. Each event brings only some of it. */
interface Input {
  session_id: string;
  turn_id?: string; // Codex
  hook_event_name: string;
  cwd: string;
  transcript_path: string; // Codex
  workspace_roots: string[]; // Cursor
  agent_id?: string; // of a background agent of Claude
  background_tasks?: { type: string }[]; // what Claude itself still waits for
  prompt?: string;
  last_assistant_message?: string;
  text: string; // Cursor's answer
  tool_name: string;
  tool_input: Record<string, unknown> & { questions?: Question[] };
}

const LONGEST = 20_000; // characters of a request on a card
const INTERRUPTED = 'Interrupted.'; // the hook brings no text of its own
const PREVIEW = 200; // characters of the user's last prompt on a card
const WRAPPING = /^\s*# [^]*\n## My request[^\n]*:\s*/; // what the Codex app puts before a prompt, such as selected text

type Program = { id: number; program: string };
type Update = Pick<Session, 'sessionId' | 'cwd' | 'agent'> & Partial<Pick<Session, 'name' | 'app' | 'status' | 'pid' | 'turnStartedAt'>> & { prompt?: string };
/** What an answer file holds: the user's reply, or a sign that they are at the session itself. */
type Answer = { type: 'answer'; answers: Record<string, string> } | { type: 'decision'; allow: boolean } | { type: 'reveal' | 'dismiss' | 'seen' };

const PATIENCE = 100; // polls without a widget: one that was just started, or a computer waking up, needs a moment

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const input: Input = JSON.parse(fs.readFileSync(0, 'utf8'));
  core.prepare();
  if (process.argv[2] === 'codex') return codex(input);
  if (process.argv[2] === 'cursor') return cursor(input);
  const sessionId = input.session_id;
  const session = () => core.readSessions().find((s) => s.sessionId === sessionId);
  const project = path.basename(input.cwd);
  const item = { id: randomUUID(), host: core.HOST, sessionId, project, time: Date.now() };

  if (input.hook_event_name !== 'PermissionRequest') {
    if (input.agent_id) return; // an API error of a subagent, while the session goes on
    core.removeFinished(sessionId);
    if (input.hook_event_name === 'UserPromptSubmit') keepPrompt(sessionId, input.prompt);
    if (input.hook_event_name === 'SessionEnd') fs.rmSync(promptFile(sessionId), { force: true });
    // Claude also stops while its background agents work, and goes on by itself. An API error brings its own event.
    const paused = input.background_tasks?.some(({ type }) => type === 'subagent' || type === 'workflow');
    const ended = /^(Stop|StopFailure|Interrupt)$/.test(input.hook_event_name) && !paused && session();
    if (ended) {
      save({ ...item, type: 'finished', title: ended.name ?? project, prompt: core.readJson(promptFile(sessionId)), text: input.last_assistant_message ?? (input.hook_event_name === 'Interrupt' ? INTERRUPTED : '') });
      startWidget();
    }
    return;
  }

  const asking = session();
  if (!asking || !startWidget()) return;
  const { tool_name: tool, tool_input: toolInput } = input;
  const title = asking.name ?? project;
  const request = { ...item, hookPid: process.pid, title };
  // Like Codex, Claude shows the prompt of a background agent only after this hook has ended.
  const held = !!input.agent_id;
  if (tool === 'AskUserQuestion') save({ ...request, type: 'question', questions: toolInput.questions ?? [], held });
  else save({ ...request, type: 'permission', tool, detail: describe(toolInput), held });
  process.on('exit', () => core.removeItem(item.id));
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => process.exit());

  // Claude does not tell the hook when the terminal answers first, but its session stops waiting.
  for (let wasWaiting = false, missed = 0; ; await sleep(100)) {
    const answer = core.readJson<Answer>(path.join(core.ITEMS, `${item.id}.answer`));
    if (held) {
      missed = core.someoneListens() ? 0 : missed + 1;
      if (missed > PATIENCE || (answer && answer.type !== 'decision' && answer.type !== 'answer')) return;
    }
    if (answer) {
      const decision = answer.type === 'answer'
        ? { behavior: 'allow', updatedInput: { ...toolInput, answers: answer.answers } }
        : answer.type === 'decision' && answer.allow ? { behavior: 'allow', ...(tool === 'ExitPlanMode' && { updatedInput: toolInput }) } : { behavior: 'deny', message: 'The user denied this in Beekeeper.' };
      console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } }));
      return;
    }
    const status = session()?.status;
    if (!status || (wasWaiting && status !== 'waiting')) return;
    wasWaiting ||= status === 'waiting';
  }
}

/** The user may have switched to a terminal while Codex was starting this hook. */
function codexTurnStart(log: string, turnId?: string): number | undefined {
  // Read backwards only as far as the latest turn boundary. A partial last line is normal.
  for (let end = log.length; end > 0;) {
    const start = log.lastIndexOf('\n', end - 1) + 1;
    const line = log.slice(start, end);
    end = start - 1;
    if (!/task_started|task_complete|turn_aborted/.test(line)) continue;
    try {
      const { type, timestamp, payload } = JSON.parse(line);
      if (type !== 'event_msg') continue;
      if (payload.type === 'task_complete' || payload.type === 'turn_aborted') return;
      if (payload.type !== 'task_started') continue;
      if (turnId && payload.turn_id !== turnId) return;
      const time = Date.parse(timestamp);
      const age = Date.now() - time;
      if (age >= 0 && age < 60_000) return time;
      return;
    } catch {} // incomplete line
  }
}

async function codex(input: Input): Promise<void> {
  const { session_id: sessionId, hook_event_name: event, transcript_path: transcript, cwd } = input;
  if (event === 'SessionEnd') return forget(sessionId);
  const log = fs.readFileSync(transcript, 'utf8');
  const { source, originator } = JSON.parse(log.slice(0, log.indexOf('\n'))).payload;
  if (!APPS[originator] || typeof source !== 'string') return; // started by another program or another agent
  const terminal = await codexInTerminal(sessionId, cwd, event === 'SessionStart' || event === 'UserPromptSubmit').catch(() => undefined);
  const app = terminal ? 'cli' : APPS[originator]; // a terminal can go on with a thread of the others

  const statuses: Record<string, string> = { UserPromptSubmit: 'busy', PermissionRequest: 'busy', PreToolUse: 'busy', PostToolUse: 'busy' };
  const session = await remember({
    sessionId, cwd, app, agent: 'codex', ...(terminal && { pid: terminal }),
    name: threadName(sessionId), prompt: input.prompt?.replace(WRAPPING, ''),
    ...(event === 'UserPromptSubmit' && app === 'vscode' && { turnStartedAt: codexTurnStart(log, input.turn_id) }),
    status: statuses[event] ?? 'idle',
  }, event === 'SessionStart', (chain) => chain.find(({ program }) => /(^|[\\/])codex(\.exe)?$/i.test(program)));
  if (!session) return;
  if (event === 'Stop') return finish(session, input.last_assistant_message, 'question'); // still to be answered
  if (event === 'Interrupt') return finish(session, INTERRUPTED);
  if (event === 'PreToolUse') { // only for its questions. It shows them itself, and the answer to an async one is the next prompt
    save({ ...itemOf(session), type: 'question', questions: codexQuestions(input.tool_input), openOnly: true });
    startWidget();
    return;
  }
  if (event !== 'PermissionRequest') return clear(sessionId);

  // With automatic review nobody is asked.
  const reviewer = log.slice(log.lastIndexOf('"approvals_reviewer":"')).split('"')[3];
  if (reviewer !== 'user' || !startWidget()) return;
  const { tool_name: tool, tool_input: toolInput } = input;
  const detail = describe(toolInput);
  const item = itemOf(session);
  const request = { ...item, type: 'permission' as const, tool, detail };
  // Once this hook ends, Codex asks. The card then only leads there, until Codex moves on.
  const onlyOpen = () => save({ ...request, id: randomUUID(), openOnly: true, transcript, size: core.fileSize(transcript) });
  if (app === 'desktop') return onlyOpen(); // no way to tell when the user is looking at it

  save({ ...request, held: true, hookPid: process.pid });
  process.on('exit', () => core.removeItem(item.id));
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => process.exit());
  for (let missed = 0; missed < PATIENCE; missed = core.someoneListens() ? 0 : missed + 1) {
    const answer = core.readJson<Answer>(path.join(core.ITEMS, `${item.id}.answer`));
    if (answer?.type === 'decision') {
      const decision = answer.allow ? { behavior: 'allow' } : { behavior: 'deny', message: 'The user denied this in Beekeeper.' };
      console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } }));
    }
    if (answer?.type === 'seen') onlyOpen();
    if (answer) return;
    await sleep(100);
  }
  onlyOpen(); // for when the widget is back, as after a laptop has slept
}

/**
 * Codex may run the threads of all its terminals in one process of its own, which is then the one that runs this hook. This
 * finds the Codex in the terminal that shows the thread. `typed`: the user has just pressed Enter there.
 */
async function codexInTerminal(sessionId: string, cwd: string, typed: boolean): Promise<number | undefined> {
  if (process.platform === 'win32') return undefined;
  const { stdout } = await run('ps', ['-eo', 'pid=,ppid=,tty=,args='], { maxBuffer: 1 << 24 });
  const all = [...stdout.matchAll(/^ *(\d+) +(\d+) +(\S+) +(.*)$/gm)].map(([, pid, parent, tty, args]) => ({ pid: Number(pid), parent: Number(parent), tty, args }));
  const table = new Map(all.map(({ pid, parent }) => [pid, { parent, program: '' }]));
  const servers = all.filter(({ args }) => / app-server .*--managed-daemon/.test(args)).map(({ pid }) => pid);
  const server = core.climb(process.ppid, table).find((pid) => servers.includes(pid));
  if (!server) return undefined;

  const terminals = all.filter(({ tty, args }) => !tty.startsWith('?') && /^(\S*\/)?codex(?! exec )( |$)/.test(args));
  const known = core.readJson<Session>(path.join(core.AGENTS, `${path.basename(sessionId)}.json`))?.pid;
  const others = core.list(core.AGENTS).filter((name) => name.endsWith('.json') && name !== `${path.basename(sessionId)}.json`)
    .map((name) => ({ file: path.join(core.AGENTS, name), session: core.readJson<Session>(path.join(core.AGENTS, name)) }));
  const isLast = ({ pid }: { pid: number }) => pid === known;
  const isResumed = ({ args }: { args: string }) => args.includes(sessionId);
  const isFree = ({ pid }: { pid: number }) => !others.some(({ session }) => session?.pid === pid);
  if (!typed) return (terminals.find(isLast) ?? terminals.find((t) => isResumed(t) && isFree(t)))?.pid;

  // Linux changes this time only once in each 8 seconds of the clock, so several may seem used just now.
  const readAt = ({ tty }: { tty: string }) => fs.statSync(path.join('/dev', tty), { throwIfNoEntry: false })?.atimeMs ?? 0;
  const since = Math.floor((Date.now() - 2000) / 8000) * 8000;
  let used = terminals.filter((t) => readAt(t) >= since).sort((a, b) => readAt(b) - readAt(a));
  if (!used.length) return terminals.find(isLast)?.pid; // the prompt had waited for its turn
  if (used.length > 1) {
    const folders = new Map(await Promise.all(used.map(async ({ pid }) => [pid, await folderOf(pid).catch(() => undefined)] as const)));
    const hidden = await hiddenPanes();
    const hints = [(t: { pid: number }) => !core.climb(t.pid, table).some((pid) => hidden.includes(pid)), isLast, isResumed, (t: { pid: number }) => folders.get(t.pid) === cwd, isFree];
    for (const hint of hints) if (used.some(hint)) used = used.filter(hint);
  }
  const [{ pid }] = used;
  // It may have shown another thread before, which may still be at work.
  for (const { file, session } of others) if (session?.pid === pid) core.writeAtomically(file, { ...session, pid: server });
  return pid;
}

/** The processes of the tmux panes that no terminal can have typed into. */
async function hiddenPanes(): Promise<number[]> {
  const { stdout } = await run('tmux', ['list-panes', '-a', '-F', '#{pane_pid} #{&&:#{session_attached},#{&&:#{window_active},#{pane_active}}}']).catch(() => ({ stdout: '' }));
  return stdout.split('\n').filter((line) => line.endsWith(' 0')).map((line) => parseInt(line, 10));
}

async function folderOf(pid: number): Promise<string | undefined> {
  if (process.platform === 'linux') return fs.readlinkSync(`/proc/${pid}/cwd`);
  const { stdout } = await run('lsof', ['-a', '-d', 'cwd', '-p', String(pid), '-Fn']);
  return stdout.match(/^n(.*)$/m)?.[1];
}

/** `request_user_input` has a `question` with labelled options, `request_user_input_async` a `title` with plain ones. */
function codexQuestions({ questions = [] }: Input['tool_input']): Question[] {
  return (questions as { question?: string; title?: string; options?: (string | Question['options'][number])[] }[]).map(({ question, title, options }) => ({
    question: question ?? title ?? '',
    options: (options ?? []).map((option) => (typeof option === 'string' ? { label: option } : option)),
  }));
}

/** Cursor's permission hook runs for every command, whether or not Cursor would ask, so there are no permission cards. */
async function cursor(input: Input): Promise<void> {
  const { session_id: sessionId, hook_event_name: event, workspace_roots: [cwd] } = input;
  const answer = path.join(core.AGENTS, `${path.basename(sessionId)}.text`);
  if (event === 'afterAgentResponse') {
    core.writeAtomically(answer, input.text.replace(/^> Auto routed to .*\n+/, ''));
    return;
  }
  if (event === 'sessionEnd') return forget(sessionId);
  const statuses: Record<string, string | undefined> = { beforeSubmitPrompt: 'busy', stop: 'idle' };
  const status = statuses[event];
  const update = () => remember({
    sessionId, cwd, agent: 'cursor', name: chatTitle(sessionId), prompt: input.prompt, ...(status && { status }),
    // Only the CLI. Its launcher is the outermost of its processes. The editor runs the same hooks.
  }, event === 'sessionStart', (chain) => chain.reverse().find(({ program }) => /[\\/]cursor-agent([\\/]|$)|[\\/]agent$/.test(program)));
  const session = await update();
  if (!session) return;
  if (event === 'beforeSubmitPrompt') {
    clear(sessionId);
    fs.rmSync(answer, { force: true });
  }
  if (event === 'stop') {
    const stoppedAt = Date.now();
    // Cursor starts this hook without waiting for the one that brings the text, and may still be naming a new chat.
    for (let i = 0; i < 20 && !(fs.existsSync(answer) && chatTitle(sessionId)); i++) await sleep(100);
    if (core.promptedAt(sessionId) > stoppedAt) return; // the user went on meanwhile
    finish((await update()) ?? session, core.readJson<string>(answer));
  }
}

/** Updates the record of a session, for agents that keep none. Undefined if its process is not found. */
async function remember({ prompt, ...now }: Update, started: boolean, findProcess: (chain: Program[]) => Program | undefined): Promise<Session | undefined> {
  const { sessionId } = now;
  const file = path.join(core.AGENTS, `${path.basename(sessionId)}.json`);
  const old = core.readJson<Session>(file);
  let pid = now.pid ?? (!started && old && core.alive(old.pid) ? old.pid : undefined);
  if (!pid) {
    const table = await core.processes();
    pid = findProcess(core.climb(process.ppid, table).map((id) => ({ id, program: table.get(id)?.program ?? '' })))?.id;
  }
  if (!pid) return undefined;
  const session = { status: 'idle', ...old, ...now, pid, host: core.HOST, updatedAt: Date.now(), name: now.name ?? old?.name ?? prompt?.trim().split('\n')[0].slice(0, 60) };
  core.writeAtomically(file, session);
  if (prompt !== undefined) keepPrompt(sessionId, prompt);
  return session;
}

const promptFile = (sessionId: string) => path.join(core.PROMPTED, path.basename(sessionId));

/** For the card. Claude also starts turns by itself, as when a background task ends. Those say nothing about the user. */
function keepPrompt(sessionId: string, prompt = ''): void {
  if (/^<(task-notification|agent-message)\b/.test(prompt)) return;
  core.writeAtomically(promptFile(sessionId), prompt.trim().replace(/\s+/g, ' ').slice(0, PREVIEW));
}

function forget(sessionId: string): void {
  clear(sessionId);
  fs.rmSync(promptFile(sessionId), { force: true });
  for (const end of ['json', 'text']) fs.rmSync(path.join(core.AGENTS, `${path.basename(sessionId)}.${end}`), { force: true });
}

function clear(sessionId: string, keep?: Item['type']): void {
  for (const item of core.readItems()) if (item.sessionId === sessionId && item.type !== keep) core.removeItem(item.id);
}

function itemOf({ sessionId, agent, name, cwd }: Session) {
  const project = path.basename(cwd);
  return { id: randomUUID(), host: core.HOST, sessionId, project, agent, title: name ?? project, time: Date.now() };
}

const save = (item: Item) => core.writeAtomically(path.join(core.ITEMS, `${item.id}.json`), item);

function finish(session: Session, text: string | undefined, keep?: Item['type']): void {
  clear(session.sessionId, keep);
  save({ ...itemOf(session), type: 'finished', prompt: core.readJson(promptFile(session.sessionId)), text: text ?? '' });
  startWidget();
}

/** The name Codex gave the thread. It has none until the first answer. */
function threadName(id: string): string | undefined {
  const file = path.join(process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex'), 'session_index.jsonl');
  if (!fs.existsSync(file)) return undefined;
  const line = fs.readFileSync(file, 'utf8').split('\n').reverse().find((l) => l.includes(id));
  return line && JSON.parse(line).thread_name;
}

/** The name Cursor's CLI gave the chat, a moment after its first prompt. Undocumented. */
function chatTitle(id: string): string | undefined {
  const chats = path.join(os.homedir(), '.cursor', 'chats'); // <hash of the folder>/<session id>
  for (const folder of core.list(chats)) {
    const title = core.readJson<{ title?: string }>(path.join(chats, folder, path.basename(id), 'meta.json'))?.title;
    if (title) return title;
  }
  return undefined;
}

/** All that the user would allow, so that nothing is approved unseen. */
function describe(toolInput: Input['tool_input']): string {
  const text = Object.entries(toolInput).map(([name, value]) => {
    const shown = typeof value === 'string' ? value : JSON.stringify(value);
    if (name === 'plan') return `${shown}\n`; // Markdown, so what follows needs a line between
    return name === 'command' ? shown : `${name}: ${shown}`;
  }).join('\n');
  const more = text.length - LONGEST;
  return more > 0 ? `${text.slice(0, LONGEST)}\n\n${more} more characters are not shown here. Open the session to read them.` : text;
}

/** On the user's own PC, sessions in a plain terminal need the widget even with no VS Code open. False if there is none. */
function startWidget(): boolean {
  if (core.someoneListens()) return true;
  const widget = core.readJson<{ path: string }>(path.join(core.BASE, 'widget.json'))?.path; // written by the local extension
  if (!widget || !fs.existsSync(widget)) return false;
  spawn(widget, ['--on-demand'], { detached: true, stdio: 'ignore' }).unref();
  return true;
}

main().then(() => process.exit(0), () => process.exit(0));
