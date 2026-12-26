// Puts the hooks in place, for the host extension and for the standalone widget.
// Usage by the widget: node install.js check|add <path of the widget>
// VS Code runs `install.js remove` after the extension was uninstalled.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as core from './core';

type Events = Record<string, number> | string[]; // with seconds, or for Cursor only names
interface Hook { type?: string; command: string; timeout?: number; statusMessage?: string }
interface Group { matcher?: string; hooks?: Hook[] }

const COMMON_EVENTS = { Stop: 10, UserPromptSubmit: 10, SessionEnd: 10, PermissionRequest: 86400 }; // seconds
const CLAUDE_EVENTS = { ...COMMON_EVENTS, StopFailure: 10, Interrupt: 10 };
const CODEX_EVENTS = { ...COMMON_EVENTS, PreToolUse: 10, PostToolUse: 10, SessionStart: 10, SessionEnd: 3, Interrupt: 3 }; // 3 is the most Codex allows for these two
const CODEX_QUESTIONS: Record<string, string> = { PreToolUse: '^request_user_input(_async)?$', PostToolUse: '^request_user_input$' }; // the only tools we need to know of
const CURSOR_EVENTS = ['sessionStart', 'beforeSubmitPrompt', 'afterAgentResponse', 'stop', 'sessionEnd'];

const windows = process.platform === 'win32';
const OLD_BASE = path.join(os.homedir(), '.agent-notifier'); // the folder up to 0.7.0

/** What the hooks run. Its path never changes, while VS Code's own Node.js moves with every update. */
function writeLauncher(folder: string): void {
  const node = process.execPath;
  if (windows) {
    // An installed Node.js comes first here, since a waiting hook would keep Code.exe in use during an update.
    fs.writeFileSync(path.join(folder, 'hook.cmd'), [
      '@echo off',
      'cd /d "%~dp0"', // the agent's folder may hold a node.exe of its own
      'for %%N in (node.exe) do if not "%%~$PATH:N"=="" (',
      '  node "%~dp0hook.js" %*',
      '  exit /b',
      ')',
      'set ELECTRON_RUN_AS_NODE=1',
      // cmd reads this file in an old code page, so let it fill in the part with the user's name.
      `"${node.replace(/%/g, '%%').replace(process.env.LOCALAPPDATA ?? '\0', '%LOCALAPPDATA%')}" "%~dp0hook.js" %*`,
      '',
    ].join('\r\n'));
    return;
  }
  const launcher = path.join(folder, 'hook');
  fs.writeFileSync(`${launcher}.${process.pid}`, `#!/bin/sh
cd "\${0%/*}" || exit 0
node='${node.replace(/'/g, "'\\''")}'
[ -x "$node" ] || node=$(command -v node) || exit 0
ELECTRON_RUN_AS_NODE=1 exec "$node" ./hook.js "$@"
`, { mode: 0o700 });
  fs.renameSync(`${launcher}.${process.pid}`, launcher); // a hook may be starting right now
}

/** Also keeps the old folder's hook working: settings, sessions already running and hooks trusted in Codex still call it. */
function writeLaunchers(): void {
  writeLauncher(core.BASE);
  if (!fs.existsSync(OLD_BASE)) return;
  fs.writeFileSync(path.join(OLD_BASE, 'hook.js'), "try { require('../.beekeeper/hook.js'); } catch {}\n");
  writeLauncher(OLD_BASE);
}

/** Puts what the hooks run in a stable place, since the extension's own folder changes with each version. */
export function writeScripts(): void {
  core.prepare();
  for (const name of ['core.js', 'hook.js']) fs.copyFileSync(path.join(__dirname, name), path.join(core.BASE, name));
  writeLaunchers();
}

/** Forward slashes work in Git Bash, cmd and PowerShell alike. PowerShell cannot run a quoted path. */
function hookCommand(argument: string): string {
  const command = path.join(core.BASE, windows ? 'hook.cmd' : 'hook').replace(/\\/g, '/');
  return (windows && !command.includes(' ') ? command : `"${command}"`) + argument;
}

/** The settings files of the agents on this machine, with the events and the argument for each. */
export function hookFiles(): [file: string, events: Events, argument: string][] {
  const home = os.homedir();
  const files: [string, Events, string][] = [[path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(home, '.claude'), 'settings.json'), CLAUDE_EVENTS, '']];
  const codexHome = process.env.CODEX_HOME ?? path.join(home, '.codex');
  if (fs.existsSync(codexHome)) files.push([path.join(codexHome, 'hooks.json'), CODEX_EVENTS, ' codex']);
  const cursorHome = path.join(home, '.cursor');
  if (fs.existsSync(cursorHome)) files.push([path.join(cursorHome, 'hooks.json'), CURSOR_EVENTS, ' cursor']);
  return files;
}

const OURS = /[\\/]\.(beekeeper|agent-notifier)[\\/]hook\b/; // also as added by earlier versions
const isOurs = (hook: Hook) => OURS.test(hook.command);
const isOld = (hook: Hook) => isOurs(hook) && hook.command.includes('.agent-notifier');

function addHooks(file: string, events: Events, argument: string): void {
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '{}';
  const settings = JSON.parse(text); // if this fails, the caller shows the error and this file is not written
  settings.hooks ??= {};
  if (events === CURSOR_EVENTS) settings.version ??= 1;
  const command = hookCommand(argument);
  if (Array.isArray(events)) { // Cursor: no groups, unlike the other two
    for (const event of events) {
      const hooks: Hook[] = (settings.hooks[event] ??= []);
      for (const hook of hooks.filter(isOld)) hook.command = command;
      if (!hooks.some(isOurs)) hooks.push({ command, timeout: 10 });
    }
  } else for (const [event, timeout] of Object.entries(events)) {
    const groups: Group[] = (settings.hooks[event] ??= []);
    for (const hook of groups.flatMap((group) => group.hooks ?? []).filter(isOld)) hook.command = command;
    if (groups.some((group) => group.hooks?.some(isOurs))) continue;
    const hook: Hook = { type: 'command', command, timeout };
    // Codex shows this instead of its own prompt while the hook waits.
    if (argument && event === 'PermissionRequest') hook.statusMessage = 'Waiting for Beekeeper. Dismiss its card to answer here';
    const matcher = CODEX_QUESTIONS[event];
    groups.push({ ...(matcher && { matcher }), hooks: [hook] });
  }
  // Keep the backup from before our hooks when more are added later.
  if (text !== '{}' && !OURS.test(text)) fs.writeFileSync(`${file}.beekeeper-backup`, text, { mode: 0o600 });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n', { mode: 0o600 });
}

/** What to tell the user afterwards. */
export function addAllHooks(): string {
  const files = hookFiles();
  for (const file of files) addHooks(...file);
  return `Hooks added. Sessions you start from now on will use them.${files.some(([, events]) => events === CODEX_EVENTS) ? ' Codex asks you to review them first.' : ''}`;
}

function removeHooks(file: string): void {
  if (!fs.existsSync(file)) return;
  const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
  let found = false;
  for (const [event, entries] of Object.entries<(Hook & Group)[]>(settings.hooks ?? {})) {
    const kept = entries.map((entry) => (entry.hooks ? { ...entry, hooks: entry.hooks.filter((hook) => !isOurs(hook)) } : entry))
      .filter((entry, i) => (entry.hooks ? entry.hooks.length || !entries[i].hooks?.length : !isOurs(entry)));
    if (JSON.stringify(kept) === JSON.stringify(entries)) continue;
    found = true;
    if (kept.length) settings.hooks[event] = kept;
    else delete settings.hooks[event];
  }
  if (found) fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n', { mode: 0o600 });
}

function removeAllHooks(): void {
  for (const [file] of hookFiles()) {
    try {
      removeHooks(file);
    } catch {} // not valid JSON: leave it alone
  }
  // Running sessions still call the hook, so its folder stays. Without this file it starts nothing.
  fs.rmSync(path.join(core.BASE, 'widget.json'), { force: true });
}

if (require.main === module && process.argv.includes('remove')) removeAllHooks(); // VS Code adds an argument of its own
else if (require.main === module) {
  const [, , action, widget] = process.argv;
  core.prepare();
  writeLaunchers();
  core.writeAtomically(path.join(core.BASE, 'widget.json'), { path: widget, node: process.execPath });
  if (action === 'add') console.log(addAllHooks());
  // Prints the files that lack a hook of ours, all of them or one that is new in this version.
  else for (const [file, events] of hookFiles()) {
    const hooks = core.readJson<{ hooks?: Record<string, unknown> }>(file)?.hooks;
    const names = Array.isArray(events) ? events : Object.keys(events);
    if (names.some((event) => !OURS.test(JSON.stringify(hooks?.[event] ?? '')))) console.log(file);
  }
}
