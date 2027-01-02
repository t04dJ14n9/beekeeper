// Watches this machine's Claude and Codex sessions and the files its hooks write. Used by the host extension and by
// standalone.js. Several copies may run at once: the widget ignores repeats.
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Agent, Card, HostMessage, SessionReport, ToHost } from '../../messages';

export const BASE = path.join(os.homedir(), '.beekeeper');
export const HOST = hostName();
export const ITEMS = path.join(BASE, 'items'); // <id>.json from a hook, <id>.answer for it
export const PROMPTED = path.join(BASE, 'prompted'); // <session id>, holding the start of the user's last prompt since that was sent
const LISTENERS = path.join(BASE, 'listeners'); // <host>.<pid> of each reporter with a connected widget, holding when it last reached it
export const AGENTS = path.join(BASE, 'agents'); // <session id>.json, kept by the hook for agents without such files
const SESSIONS = path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude'), 'sessions');
const DAY = 24 * 60 * 60 * 1000;

/** A card as the hook saves it, with what the widget need not know. */
export type Item = Card & { time: number; hookPid?: number; transcript?: string; size?: number };

/** A running session, as Claude or our hook records it. */
export interface Session {
  sessionId: string;
  pid: number;
  cwd: string;
  status: string;
  updatedAt: number;
  name?: string;
  kind?: string; // Claude only
  entrypoint?: string; // Claude only
  agent?: Agent; // the others only
  app?: string; // Codex only
  turnStartedAt?: number; // Codex in VS Code can report the submission before its hook ran
  host?: string; // the others only
}

/** The name of this computer. It must stay the same while programs run, or they no longer match each other's cards. */
function hostName(): string {
  if (process.platform === 'darwin') {
    // The usual name changes with the network, and even this one when another computer there has it. Keep the first.
    try {
      const [, computer] = execFileSync('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { encoding: 'utf8' }).match(/"IOPlatformUUID" = "(.+?)"/)!;
      const file = path.join(BASE, `host-${computer}`); // this folder may be copied to another Mac, or shared
      const kept = readJson<string>(file);
      if (kept) return kept;
      const name = execFileSync('/usr/sbin/scutil', ['--get', 'LocalHostName'], { encoding: 'utf8' }).trim();
      fs.mkdirSync(BASE, { recursive: true, mode: 0o700 });
      writeAtomically(file, name);
      return name;
    } catch {}
  }
  return os.hostname() + (/microsoft/i.test(os.release()) ? ' (WSL)' : ''); // WSL has the name of its PC
}

export type ProcessTable = Map<number, { parent: number; program: string }>;

export function prepare(): void {
  for (const dir of [BASE, ITEMS, PROMPTED, LISTENERS, AGENTS]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

export function writeAtomically(file: string, value: unknown): void {
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(temporary, file);
}

export function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined; // removed or being written
  }
}

export function list(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Every process with its parent and program path. */
export async function processes(): Promise<ProcessTable> {
  const windows = process.platform === 'win32';
  const script = 'Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, ExecutablePath | % { "$($_.ProcessId) $($_.ParentProcessId) $($_.ExecutablePath)" }';
  const { stdout } = await promisify(execFile)(
    windows ? 'powershell.exe' : 'ps',
    windows ? ['-NoProfile', '-Command', script] : ['-eo', 'pid=,ppid=,args='],
    { windowsHide: true, maxBuffer: 1 << 24 },
  );
  return new Map(stdout.trim().split(/\r?\n/).map((line) => {
    const [pid, parent, ...rest] = line.trim().split(/\s+/);
    return [Number(pid), { parent: Number(parent), program: windows ? rest.join(' ') : (rest[0] ?? '') }];
  }));
}

/** A process, its parent, and so on up. */
export function climb(pid: number, table: ProcessTable): number[] {
  const chain: number[] = [];
  for (let next: number | undefined = pid; next && !chain.includes(next); next = table.get(next)?.parent) chain.push(next);
  return chain;
}

export function readSessions(): Session[] {
  return [...claudeSessions(), ...otherSessions()];
}

function otherSessions(): Session[] {
  const waiting = readItems().filter((item) => item.type !== 'finished').map((item) => item.sessionId);
  const sessions: Session[] = [];
  for (const name of list(AGENTS).filter((n) => n.endsWith('.json'))) {
    const file = path.join(AGENTS, name);
    const session = readJson<Session>(file);
    if (!session || (session.host ?? HOST) !== HOST) continue;
    if (alive(session.pid)) sessions.push(waiting.includes(session.sessionId) ? { ...session, status: 'waiting' } : session);
    else for (const end of ['json', 'text']) fs.rmSync(file.replace(/json$/, end), { force: true });
  }
  return sessions;
}

/** Claude's own record of its running sessions. Undocumented. */
function claudeSessions(): Session[] {
  return list(SESSIONS)
    .filter((name) => /^\d+\.json$/.test(name) && alive(Number(name.slice(0, -5))))
    .map((name) => readJson<Session>(path.join(SESSIONS, name)))
    .filter((session): session is Session => !!session?.sessionId && session.kind === 'interactive');
}

export function readItems(): Item[] {
  const items: Item[] = [];
  for (const name of list(ITEMS).filter((n) => n.endsWith('.json'))) {
    const item = readJson<Item>(path.join(ITEMS, name));
    if (!item || item.host !== HOST) continue; // several computers may share this folder
    // Codex writes to its transcript again once a prompt of its own has been answered.
    const answered = item.transcript && fileSize(item.transcript) !== item.size;
    const stale = answered || (item.hookPid ? !alive(item.hookPid) : Date.now() - item.time > DAY);
    if (stale) removeItem(item.id);
    else items.push(item);
  }
  return items.sort((a, b) => a.time - b.time);
}

export function fileSize(file: string): number | undefined {
  return fs.statSync(file, { throwIfNoEntry: false })?.size;
}

export function removeItem(id: string): void {
  for (const end of ['json', 'answer']) fs.rmSync(path.join(ITEMS, `${id}.${end}`), { force: true });
}

export function removeFinished(sessionId: string, id?: string): void {
  for (const item of readItems()) {
    if (item.type === 'finished' && item.sessionId === sessionId && (!id || item.id === id)) removeItem(item.id);
  }
}

/** A passive handoff must never replace an explicit answer, including one from another window. */
function release(id: string, signal: { type: 'seen' | 'reveal' | 'dismiss' }): void {
  try {
    fs.writeFileSync(path.join(ITEMS, `${id}.answer`), JSON.stringify(signal), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
}

/** Codex shows its own prompt only after the hook ends, so end it when the user gets there. */
export function letCodexAsk(shouldEnd: (item: Item) => boolean): void {
  for (const item of readItems()) {
    if (item.type !== 'finished' && item.held && shouldEnd(item)) release(item.id, { type: 'seen' });
  }
}

export function promptedAt(sessionId: string): number {
  return fs.statSync(path.join(PROMPTED, sessionId), { throwIfNoEntry: false })?.mtimeMs ?? 0;
}

export function someoneListens(): boolean {
  return list(LISTENERS).some((name) => name.startsWith(`${HOST}.`) && Date.now() - (readJson<number>(path.join(LISTENERS, name)) ?? 0) < 10_000);
}

/** Reports changes with `send(message)`, which resolves to whether the widget got the message. */
export class Reporter {
  private readonly listener: string;
  readonly send: (message: HostMessage) => Promise<boolean>;
  private sent = new Set<string>(); // card ids
  private sentSessions: string | undefined;
  private sentOpen = false;
  private ticking = false;
  private reachedAt = 0;

  constructor(send: (message: HostMessage) => Promise<boolean>) {
    this.listener = path.join(LISTENERS, `${HOST}.${process.pid}`);
    this.send = async (message) => {
      const ok = await send(message);
      if (ok) {
        this.reachedAt = Date.now();
        try {
          writeAtomically(this.listener, this.reachedAt); // tells hooks it is worth waiting
        } catch {} // Windows refuses while a hook is reading it. The next one is soon enough
      }
      return ok;
    };
    prepare();
    // Prompts of sessions that were killed, and so did not remove them.
    const running = readSessions().map(({ sessionId }) => sessionId);
    for (const id of list(PROMPTED)) if (!running.includes(id) && Date.now() - promptedAt(id) > DAY) fs.rmSync(path.join(PROMPTED, id), { force: true });
    this.reset();
  }

  /** Forgets what the widget knows, so that everything is sent again. */
  reset(): void {
    this.sent = new Set();
    this.sentSessions = undefined;
    this.sentOpen = false;
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      if (Date.now() - this.reachedAt > 4000) await this.send({ type: 'alive' });
      const items = readItems();
      // Cards from an earlier connection may have been settled since.
      this.sentOpen ||= await this.send({ type: 'open', host: HOST, ids: items.map((item) => item.id) });
      for (const item of items) {
        const { hookPid, time, transcript, size, ...message } = item;
        if (!this.sent.has(item.id) && (await this.send(message))) this.sent.add(item.id);
      }
      for (const id of this.sent) {
        if (!items.some((item) => item.id === id) && (await this.send({ type: 'withdraw', host: HOST, id }))) this.sent.delete(id);
      }
      const sessions = readSessions().map((s): SessionReport => ({
        sessionId: s.sessionId, name: s.name ?? path.basename(s.cwd), project: path.basename(s.cwd), status: s.status, agent: s.agent, app: s.app, pid: s.pid, updatedAt: s.updatedAt, cwd: s.cwd, entrypoint: s.entrypoint,
      }));
      const text = JSON.stringify(sessions);
      if (text !== this.sentSessions && (await this.send({ type: 'sessions', host: HOST, sessions }))) this.sentSessions = text;
    } finally {
      this.ticking = false;
    }
  }

  receive(message: ToHost): void {
    if (message.type === 'connected') this.reset();
    else if (message.type === 'quit' || message.type === 'closed') this.close();
    if (!('host' in message) || message.host !== HOST) return;
    if (!message.id) return;
    const item = readJson<Item>(path.join(ITEMS, `${path.basename(message.id)}.json`));
    if (!item) return;
    const held = item.type !== 'finished' && item.held;
    const openOnly = item.type !== 'finished' && item.openOnly;
    if (message.type === 'dismiss' && (item.type === 'finished' || openOnly)) removeItem(item.id);
    else if (message.type === 'answer' || message.type === 'decision') writeAtomically(path.join(ITEMS, `${item.id}.answer`), message);
    else if (held) release(item.id, message);
  }

  close(): void {
    fs.rmSync(this.listener, { force: true });
  }
}
