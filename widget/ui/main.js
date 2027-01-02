import { chime } from './chime.js';
import { inline, markdown } from './markdown.js';
import { AROUND_TEXT, resized, WIDTH } from './size.js';
import { menuBarIcon, trayIcon } from './swarm.js';

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const MAC = navigator.userAgent.includes('Macintosh'); // there everything folds into the menu bar icon
const AGENTS = { codex: 'Codex · ', cursor: 'Cursor · ' }; // Claude goes without saying
const config = { foldAfterSeconds: 10, sound: false, showIcon: false, notifications: 'vscode' };
Object.assign(config, JSON.parse(localStorage.config ?? '{}')); // as last set, for when no VS Code is open to tell
let size = JSON.parse(localStorage.size ?? 'null') ?? { width: WIDTH };
let drag; // while the user resizes the panel
let configured = false;
let rangAt = -Infinity;
const cards = new Map(); // key -> { message, element, sources }
const seen = new Set(); // every VS Code window reports the same events
const reports = new Map(); // connection -> { host, sessions }, every live session there
const panel = document.getElementById('panel');
const content = document.getElementById('content');
const list = document.getElementById('queue');
const sessionList = document.getElementById('sessions');
const notice = document.getElementById('notice');
let localHost; // this PC, once its own reporter has connected
let expanded = false; // opened by the user, so it stays when nothing is left to answer or read
const notified = new Map(); // session -> { key, connection, message }, for withdrawal and handoff
let notifying = Promise.resolve(); // the system takes notifications and takes them back in the order that we ask
const waits = new Map(); // session that waits for the user -> the timer of its notification, if it had no card
const viewing = new Map(); // VS Code window's connection -> the sessions on screen there
const shown = new Map(); // the same, but also while another program is in front of that window
const sidebars = new Map(); // a guess only quiets the result, never a request
let windows = new Set(); // connections of the VS Code windows that can show a notification, the last one used at the end
const known = new Map(JSON.parse(localStorage.known ?? '[]')); // every session of the last day, also when it or its window is closed
const folders = JSON.parse(localStorage.folders ?? '{}'); // host -> the folder of its last VS Code window
const opened = new Map(); // VS Code window's connection -> its folder
let folded = false;
let timer;
let movedAt = 0;
let layout;
let tray; // what the icon last showed
let listed; // what the VS Code windows last got
let place; // of the window, from the left
let wanted; // the session the user is opening, and who does not have it
let hidden = true; // the whole window
let pointed = []; // on a Mac, the elements under the pointer
let openedAt = 0;
let clickedAt = 0; // anywhere on the screen, as far as is known

const HOUR = 60 * 60 * 1000;
const ACTIVE = 5 * HOUR; // after its last activity. Then a session is idle
const LISTED = 24 * HOUR; // then it is left out. One that still says it is busy got stuck

const keyOf = ({ host, id }) => JSON.stringify([host, id]);
const sessionOf = ({ host, sessionId }) => JSON.stringify([host, sessionId]);
const onScreen = (message) => [...viewing.values()].flat().includes(sessionOf(message));

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function receive(message) {
  if (message.type === 'config') {
    const wasSilent = !config.sound;
    for (const name of Object.keys(config)) config[name] = message[name] ?? config[name];
    localStorage.config = JSON.stringify(config);
    // A newly connected window may be in the background. Only a focus event promotes it.
    if (message.notifications && !windows.has(message.connection)) windows = new Set([message.connection, ...windows]);
    listed = undefined; // a new window has no list yet
    if (message.folder) opened.set(message.connection, message.folder);
    if (configured && wasSilent) ring(true); // lets the user hear what they just turned on
    configured = true;
    startCountdown();
    update();
    return;
  }
  if (message.type === 'viewing' || message.type === 'disconnected') {
    if (message.type === 'disconnected') {
      reports.delete(message.connection);
      windows.delete(message.connection);
      opened.delete(message.connection);
      for (const { sources } of cards.values()) sources.delete(message.connection);
    }
    look(message);
    if (message.type === 'disconnected') {
      for (const [session, notice] of notified) {
        if (notice.connection !== message.connection) continue;
        if (notice.message.stays && hasReport(notice.message.host)) deliver(session, notice);
        else notified.delete(session);
      }
    }
    return;
  }
  if (message.type === 'dismissed') {
    if (notified.get(message.key)?.connection === message.connection) notified.delete(message.key);
    return;
  }
  if (message.type === 'focused') {
    if (windows.delete(message.connection)) windows.add(message.connection);
    return;
  }
  if (message.type === 'sessions') {
    // An older host half does not tell the time, so count from when we learned of the status.
    const before = reports.get(message.connection)?.sessions ?? [];
    for (const s of message.sessions) s.updatedAt ??= before.find((b) => b.sessionId === s.sessionId && b.status === s.status)?.updatedAt ?? Date.now();
    reports.set(message.connection, message);
    remember(message);
    tellWaiting();
    update();
    return;
  }
  if (message.type === 'open') {
    // An older snapshot from a new window cannot invalidate another live reporter's card.
    for (const [key, { message: { host, id }, sources }] of cards) {
      if (host !== message.host) continue;
      if (message.ids.includes(id)) sources.add(message.connection);
      else {
        sources.delete(message.connection);
        if (!sources.size) {
          remove(key);
          seen.delete(key); // a snapshot is weaker than an explicit withdrawal
        }
      }
    }
    return;
  }
  if (message.type === 'local') {
    localHost = message.host;
    return;
  }
  if (message.type === 'show') {
    showEverything();
    return;
  }
  if (message.type === 'clicked') { // the card may be settled at the same moment
    const key = message.id ? keyOf(message) : [...cards].find(([, c]) => sessionOf(c.message) === sessionOf(message))?.[0];
    if (cards.has(key)) openSession(key);
    else goTo({ ...message, name: message.title });
    return;
  }
  if (message.type === 'not here') {
    notHere(message, message.connection);
    return;
  }
  const key = keyOf(message);
  if (message.type === 'withdraw') {
    seen.add(key); // a slower window may still report the question
    remove(key);
    return;
  }
  const build = { finished, question, permission }[message.type];
  if (!build) return;
  if (seen.has(key)) {
    cards.get(key)?.sources.add(message.connection);
    return;
  }
  seen.add(key);
  if (message.type === 'finished') {
    if (onScreen(message)) return;
    // Only the latest result of a session is worth keeping.
    for (const [oldKey, { message: old }] of cards) {
      if (old.type === 'finished' && old.host === message.host && old.sessionId === message.sessionId) remove(oldKey);
    }
  }
  const element = card(key, message, build(key, message));
  // The queue: whatever blocks an agent first, then finished sessions, oldest first.
  const firstFinished = [...cards.values()].find((c) => c.message.type === 'finished');
  list.insertBefore(element, message.type === 'finished' ? null : (firstFinished?.element ?? null));
  cards.set(key, { message, element, sources: new Set([message.connection]) });
  update();
  if (onScreen(message)) return;
  if (message.type === 'finished') {
    const session = sessionOf(message);
    if (hasRequest(session) || notified.get(session)?.message.stays) return;
    // A second reporter can send the result before the active window reports a terminal switch.
    // Give that window one poll to correct the hint. Never replay an old result on a later switch.
    const inSidebar = () => [...sidebars.values()].includes(session);
    const tell = () => {
      if (cards.get(key)?.message !== message || onScreen(message) || inSidebar()) return;
      if (hasRequest(session) || notified.get(session)?.message.stays) return;
      if (config.notifications === 'vscode' && shown.get([...windows].at(-1))?.includes(session)) return;
      ring(false);
      announce(key);
    };
    if (inSidebar()) setTimeout(tell, 750);
    else tell();
    return;
  }
  ring(true);
  announce(key);
  // Not while the user reads there: Allow would come to where another line was.
  if (!hidden && !panel.matches(':hover, .hover')) open().then(() => element.scrollIntoView({ block: 'nearest' }));
}

/** Tells the user of a card in a notification. The list opens only when the user asks for it. */
async function announce(key) {
  const { message } = cards.get(key);
  await notify(key, message, { title: message.title, subtitle: from(message), body: summary(message) }, message.type !== 'finished');
  if (!cards.has(key) || onScreen(message)) unnotify(sessionOf(message), key); // settled or seen meanwhile
}

/** Shows a notification in the VS Code window last used, or one of the system. Each session has only its latest. */
function notify(key, { host, id, sessionId }, texts, stays) {
  const session = sessionOf({ host, sessionId });
  unnotify(session);
  const notice = { key, message: { type: 'notify', host, id, sessionId, ...texts, stays } };
  notified.set(session, notice);
  return deliver(session, notice);
}

function deliver(session, notice) {
  notice.connection = config.notifications === 'vscode' ? [...windows].at(-1) : undefined;
  if (notice.connection === undefined) {
    const { title, subtitle, body } = notice.message;
    return inOrder('notify', { key: session, title, subtitle, body });
  }
  return invoke('send_to', { connection: notice.connection, message: notice.message });
}

/** Takes back the notification of a session, if it still tells of `key`. */
function unnotify(session, key = notified.get(session)?.key) {
  if (!notified.has(session) || notified.get(session).key !== key) return;
  notified.delete(session);
  inOrder('unnotify', { key: session });
  const [host, sessionId] = JSON.parse(session);
  invoke('send', { message: { type: 'unnotify', host, sessionId } }); // any window may show it
}

const inOrder = (command, args) => (notifying = notifying.then(() => invoke(command, args)).catch(() => {}));

const hasRequest = (session) => [...cards.values()].some(({ message }) => message.type !== 'finished' && sessionOf(message) === session);

/**
 * Tells of a session that waits for something no hook tells of, such as a form of an MCP server. When a hook does, its
 * card comes at about the same time as the status, so this gives it a moment.
 */
function tellWaiting() {
  const all = liveSessions();
  for (const [key, timer] of waits) {
    const session = all.get(key);
    if (session?.status === 'waiting' && !onScreen(session)) continue;
    clearTimeout(timer);
    waits.delete(key);
    unnotify(key, key);
  }
  for (const [key, session] of all) {
    if (session.status !== 'waiting' || onScreen(session) || waits.has(key)) continue;
    waits.set(key, hasRequest(key) ? undefined : setTimeout(() => {
      const session = liveSessions().get(key);
      if (session?.status !== 'waiting' || hasRequest(key) || onScreen(session)) return;
      ring(true);
      notify(key, session, { title: session.name, subtitle: from(session), body: 'Waiting for you' }, true);
    }, 2000));
  }
}

// Only the start: a request can be allowed on its card alone, where all of it shows.
function summary({ type, text, questions, tool, detail }) {
  const all = type === 'finished' ? markdown(text).map((node) => node.textContent).join('\n') || 'Stopped without an answer'
    : type === 'question' ? questions.map(({ question }) => question).join('\n') : `Allow ${tool}? ${detail}`;
  return all.trim().slice(0, 300);
}

function ring(waiting) {
  if (!config.sound || performance.now() - rangAt < 1000) return; // several cards at once make one sound
  rangAt = performance.now();
  const audio = new AudioContext();
  chime(audio, waiting);
  setTimeout(() => audio.close(), 2000); // while one is open, a Mac does not go to sleep
}

// Seeing a session takes its result out of the queue. Its question only hides, until you look away.
function look({ type, connection, host, sessionId, sessionIds = sessionId ? [sessionId] : [], shown: ids = sessionIds, sidebar }) {
  const hidden = new Map();
  for (const [key, { message }] of cards) {
    if (message.type !== 'finished' && onScreen(message)) hidden.set(sessionOf(message), key);
  }
  if (sidebar) sidebars.set(connection, sessionOf({ host, sessionId: sidebar }));
  else sidebars.delete(connection);
  if (type === 'viewing') viewing.set(connection, sessionIds.map((id) => sessionOf({ host, sessionId: id })));
  else viewing.delete(connection);
  if (type === 'viewing') shown.set(connection, ids.map((id) => sessionOf({ host, sessionId: id })));
  else shown.delete(connection);
  for (const [key, { message }] of cards) {
    if (message.type === 'finished' && onScreen(message)) reply(key, { type: 'dismiss' }); // seen
    else if (onScreen(message)) unnotify(sessionOf(message));
    else if (message.type === 'finished' && sidebars.get(connection) === sessionOf(message)) unnotify(sessionOf(message), key);
  }
  tellWaiting();
  update();
  for (const key of hidden.values()) {
    const { message } = cards.get(key);
    if (hasReport(message.host) && !onScreen(message)) announce(key);
  }
}

function card(key, message, content) {
  const waiting = message.type !== 'finished';
  const close = el('button', { className: 'close', textContent: '×', title: 'Dismiss' });
  close.onclick = () => reply(key, { type: 'dismiss' });
  const top = el('div', { className: 'top' },
    el('span', { className: waiting ? 'dot waiting' : 'dot unread' }),
    el('span', { className: 'title', textContent: message.title }),
    el('span', { className: 'from', textContent: from(message) }),
    close);
  const element = el('article', { className: waiting ? 'card waiting' : 'card folded' }, top, ...content);
  if (!waiting) {
    top.onclick = ({ target }) => {
      if (target === close) return;
      element.classList.toggle('folded');
      update().then(() => element.scrollIntoView({ block: 'nearest' }));
    };
  }
  return element;
}

const from = ({ agent, project, host }) => `${AGENTS[agent] ?? ''}${project} · ${host}`;

function openButton(key) {
  const button = el('button', { textContent: 'Open' });
  button.onclick = () => openSession(key);
  return button;
}

/** Goes to the session of a card. A request stays until it is settled. */
function openSession(key) {
  const { message } = cards.get(key);
  if (!hasReport(message.host)) return goTo({ ...message, name: message.title });
  openInApp({ ...message, name: message.title });
  // A socket write only started the search. Keep the card until its host confirms or it is viewed.
  reply(key, { type: 'reveal' }, true);
}

/** Goes to a session that has no card. */
function goTo(session) {
  openInApp(session);
  if (hasReport(session.host)) invoke('send', { message: { type: 'reveal', host: session.host, sessionId: session.sessionId } });
  else openWindow(session);
}

const hasReport = (host) => [...reports.values()].some((report) => report.host === host);

/** Keeps what it takes to open a session again, and goes on once a window has opened for one. */
function remember({ connection, host, sessions }) {
  for (const s of sessions) known.set(sessionOf({ host, ...s }), { host, ...s });
  for (const [key, { updatedAt }] of known) if (Date.now() - updatedAt >= LISTED) known.delete(key);
  localStorage.known = JSON.stringify([...known]);
  if (!windows.has(connection)) return;
  if (opened.has(connection)) {
    folders[host] = opened.get(connection);
    localStorage.folders = JSON.stringify(folders);
  }
  if (wanted?.opening > Date.now() && JSON.parse(wanted.session)[0] === host) {
    wanted.opening = 0;
    attach();
  }
}

/** Asks for the wanted session once more: no window has it, but one may open it from tmux or resume it. */
function attach() {
  const [host, sessionId] = JSON.parse(wanted.session);
  const { cwd, agent, app, entrypoint } = known.get(wanted.session) ?? {};
  wanted.attach = true;
  wanted.without = new Set(['terminal']);
  invoke('send', { message: { type: 'reveal', host, sessionId, id: wanted.id, attach: true, session: { cwd, agent, app, entrypoint } } });
}

/** Opens a VS Code window on the computer of the wanted session. Once it reports, `remember` goes on. */
function openWindow({ host }) {
  const { cwd } = known.get(wanted.session) ?? {};
  const connection = [...windows].at(-1);
  if (!cwd || connection === undefined || (host !== localHost && !folders[host])) return tellNowhere();
  wanted.opening = Date.now() + 3 * 60_000; // connecting to a host can take a while
  invoke('send_to', { connection, message: { type: 'open folder', cwd, folder: folders[host] } });
}

// What VS Code cannot open: threads of the Codex desktop app, and this PC's plain terminals.
function openInApp({ host, sessionId, name, id }) {
  const session = [...reports.values()].filter((r) => r.host === host).flatMap((r) => r.sessions)
    .find((s) => s.sessionId === sessionId && s.pid); // a window with an older extension reports no process
  wanted = { session: sessionOf({ host, sessionId }), name, id, without: new Set(session ? [] : ['terminal']) };
  if ((session ?? known.get(wanted.session))?.app === 'desktop') invoke('open_codex_thread', { id: sessionId });
  else if (session && host === localHost) {
    invoke('raise_terminal', { process: session.pid, name: session.name }).then((raised) => {
      if (!raised) return notHere({ host, sessionId }, 'terminal');
      const key = keyOf({ host, id });
      if (cards.get(key)?.message.type === 'finished') reply(key, { type: 'dismiss' });
    });
  }
}

// Every window of that computer has to say so, and on this one the terminals too. Older versions say nothing.
function notHere(message, where) {
  if (wanted?.session !== sessionOf(message)) return;
  wanted.without.add(where);
  const places = [...reports].filter(([, { host }]) => host === message.host).map(([connection]) => connection);
  if (message.host === localHost) places.push('terminal');
  if (!places.every((place) => wanted.without.has(place))) return;
  if (!wanted.attach) return attach();
  // Only the reporter of this PC is left, which has no window.
  if (wanted.opening === undefined && ![...reports].some(([connection, { host }]) => host === message.host && windows.has(connection))) return openWindow(message);
  tellNowhere();
}

function tellNowhere() {
  const text = `“${wanted.name}” could not be opened. It may be at work in a window or terminal on another computer.`;
  wanted = undefined;
  const connection = [...windows].at(-1);
  if (config.notifications === 'vscode' && connection !== undefined) {
    invoke('send_to', { connection, message: { type: 'nowhere', text } });
    return;
  }
  notice.textContent = text;
  notice.hidden = false;
  open().then(() => notice.scrollIntoView());
}

function finished(key, message) {
  const prompt = message.prompt ? [el('p', { className: 'prompt', textContent: `You: ${message.prompt}` })] : [];
  const text = el('div', { className: 'text markdown' }, ...markdown(message.text));
  // Fades at the end while there is more to scroll to.
  const fade = () => text.classList.toggle('more', text.scrollHeight - text.scrollTop - text.clientHeight > 2);
  text.onscroll = fade;
  new ResizeObserver(fade).observe(text);
  return [
    ...prompt,
    text,
    el('div', { className: 'actions' }, openButton(key)),
  ];
}

function permission(key, message) {
  const allow = el('button', { className: 'primary', textContent: 'Allow' });
  const deny = el('button', { textContent: 'Deny' });
  allow.onclick = () => reply(key, { type: 'decision', allow: true });
  deny.onclick = () => reply(key, { type: 'decision', allow: false });
  return [
    el('p', { className: 'text', textContent: message.tool === 'ExitPlanMode' ? 'Approve this plan?' : `Allow ${message.tool}?` }),
    // A command must show exactly as it will run. Only a plan is meant to be read as Markdown.
    message.tool === 'ExitPlanMode' ? el('div', { className: 'text markdown plan' }, ...markdown(message.detail)) : el('p', { className: 'text code', textContent: message.detail }),
    el('div', { className: 'actions' }, ...(message.openOnly ? [] : [allow, deny]), openButton(key)),
  ];
}

function question(key, message) {
  const submit = el('button', { className: 'primary', textContent: 'Submit', disabled: true });
  const fields = message.questions.map((q, index) => {
    const inputs = q.options.map((option) =>
      el('input', { type: q.multiSelect ? 'checkbox' : 'radio', name: `${key}-${index}`, value: option.label, disabled: !!message.openOnly }));
    const labels = q.options.map((option, i) =>
      el('label', {}, inputs[i],
        el('span', {}, ...inline(option.label), el('small', {}, ...inline(option.description ?? '')))));
    const node = el('fieldset', {}, el('legend', {}, ...inline(q.question)), ...labels);
    return { node, question: q.question, chosen: () => inputs.filter((i) => i.checked).map((i) => i.value) };
  });
  const form = el('form', {}, ...fields.map((f) => f.node),
    el('div', { className: 'actions' }, ...(message.openOnly ? [] : [submit]), openButton(key)));
  form.querySelectorAll('.actions button:not(.primary)').forEach((button) => (button.type = 'button'));
  form.onchange = () => (submit.disabled = fields.some((f) => f.chosen().length === 0));
  form.onsubmit = (event) => {
    event.preventDefault();
    reply(key, {
      type: 'answer',
      answers: Object.fromEntries(fields.map((f) => [f.question, f.chosen().join(', ')])),
    });
  };
  return [form];
}

async function reply(key, message, keep = false) {
  const { message: { host, id, sessionId }, element } = cards.get(key);
  const reachable = [...reports.values()].some((report) => report.host === host);
  const delivered = reachable && (await invoke('send', { message: { ...message, host, id, sessionId } }));
  if (!delivered && !['dismiss', 'seen'].includes(message.type)) {
    element.querySelector('.error')?.remove();
    element.append(el('p', { className: 'error', textContent: 'VS Code is not connected. Answer in the terminal.' }));
    open().then(() => element.lastChild.scrollIntoView({ block: 'center' }));
  } else if (!keep) {
    remove(key);
  }
}

function remove(key) {
  if (!cards.has(key)) return;
  const { message, element } = cards.get(key);
  element.remove();
  cards.delete(key);
  const session = sessionOf(message);
  if (notified.get(session)?.key === key) {
    unnotify(session);
    // Its notification had taken the place of that of an earlier request, which still waits.
    const [earlier] = [...cards].filter(([, c]) => c.message.type !== 'finished' && sessionOf(c.message) === session).at(-1) ?? [];
    if (earlier && message.type !== 'finished' && !onScreen(message)) announce(earlier);
  }
  if (!folded) startCountdown(); // the window may have shrunk away from the pointer
  update();
}

function open() {
  openedAt = performance.now();
  folded = false;
  startCountdown();
  return update();
}

function fold() {
  folded = true;
  expanded = false;
  notice.hidden = true;
  update();
}

function startCountdown() {
  clearTimeout(timer);
  if (drag) return;
  timer = setTimeout(fold, config.foldAfterSeconds * 1000);
}

function showEverything() {
  expanded = true;
  open();
}

/** Every live session of the last day, by its key. Several windows report the same ones. */
const liveSessions = () => new Map([...reports.values()].flatMap(({ host, sessions }) => sessions
  .filter((s) => Date.now() - s.updatedAt < LISTED)
  .map((s) => [sessionOf({ host, ...s }), { host, ...s }])));

const stateOf = ({ status, updatedAt }) => (['waiting', 'busy'].includes(status) ? status : Date.now() - updatedAt < ACTIVE ? 'active' : 'idle');

/** Lists the sessions that have no card above. */
function listSessions(all, carded) {
  const rank = (session) => ['waiting', 'busy', 'active', 'idle'].indexOf(stateOf(session));
  const rows = [...all].filter(([key]) => !carded.has(key)).map(([, session]) => session).sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name)).map((session) => {
    const row = el('button', { className: session.status === 'waiting' ? 'session waiting' : 'session', title: stateOf(session) },
      el('span', { className: `dot ${stateOf(session)}` }),
      el('span', { className: 'name', textContent: session.name }),
      el('span', { className: 'from', textContent: from(session) }));
    row.onclick = () => {
      goTo(session);
      fold();
    };
    return row;
  });
  sessionList.hidden = !rows.length && carded.size > 0;
  sessionList.replaceChildren(...(rows.length ? rows : [el('div', { className: 'empty', textContent: 'No sessions running' })]));
}

/** Shows the window in the size that its content needs. While the user drags one `side`, the other stays where it is. */
async function fit(side) {
  const { style, classList } = document.documentElement;
  style.setProperty('--width', `${Math.min(size.width, screen.availWidth - 24)}px`);
  if (size.height) style.setProperty('--text-height', `${size.height - AROUND_TEXT}px`);
  const height = Math.min(content.offsetHeight + 2, size.height ?? Infinity); // and the panel's border
  const [x, hangs] = await invoke('show', { width: panel.offsetWidth, height, side });
  classList.toggle('hangs', hangs);
  if (x !== place) movedAt = performance.now();
  place = x;
}

function update() {
  for (const { message, element } of cards.values()) element.hidden = onScreen(message);
  const queue = [...cards.values()].filter(({ message }) => !onScreen(message));
  const count = queue.length;
  const waiting = queue.filter(({ message }) => message.type !== 'finished').length;
  const all = liveSessions();
  const carded = new Set(queue.map(({ message }) => sessionOf(message)));
  const total = new Set([...all.keys(), ...carded]).size;

  panel.hidden = folded;
  if (!folded) listSessions(all, carded);
  const hide = folded || (count === 0 && !expanded && notice.hidden);
  hidden = hide;
  if (hide) folded = true;
  const placed = hide ? invoke('hide') : fit();
  const now = JSON.stringify([hide, content.offsetHeight, queue.map(({ message }) => keyOf(message))]);
  if (now !== layout) movedAt = performance.now();
  layout = now;

  const tooltip = `Beekeeper: ${total} ${total === 1 ? 'session' : 'sessions'}, ${waiting} waiting, ${count - waiting} finished`;
  const title = carded.size ? `${carded.size}/${total}` : total ? String(total) : '';
  const next = config.showIcon + title + tooltip;
  if (tray !== next) { // sessions change often, and the menu bar shifts with the icon
    tray = next;
    invoke('set_tray', { ...(MAC ? menuBarIcon(waiting > 0) : trayIcon(carded.size, waiting > 0)), title, tooltip, visible: config.showIcon });
  }
  tellWindows(all, queue);
  return placed;
}

/** Sends every VS Code window the sessions for its status bar: those with a request first, then finished, busy, active, idle and closed ones. */
function tellWindows(all, queue) {
  const sessions = new Map([...all].map(([key, s]) => [key, { host: s.host, sessionId: s.sessionId, title: s.name, from: from(s), status: stateOf(s) }]));
  for (const { message } of queue) {
    const { host, sessionId, title } = message;
    if (message.type === 'finished' && sessions.get(sessionOf(message))?.status === 'waiting') continue; // a request counts for more
    sessions.set(sessionOf(message), { host, sessionId, title, from: from(message), status: message.type === 'finished' ? 'finished' : 'waiting' });
  }
  const running = new Set([...reports.values()].flatMap(({ host, sessions: all }) => all.map((s) => sessionOf({ host, ...s }))));
  for (const [key, s] of known) {
    if (sessions.has(key) || running.has(key) || Date.now() - s.updatedAt >= LISTED) continue;
    sessions.set(key, { host: s.host, sessionId: s.sessionId, title: s.name, from: from(s), status: 'closed' });
  }
  const order = ['waiting', 'finished', 'busy', 'active', 'idle', 'closed'];
  const sorted = [...sessions.values()].sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status) || a.title.localeCompare(b.title));
  const text = JSON.stringify(sorted);
  if (text === listed) return;
  listed = text;
  invoke('send', { message: { type: 'list', sessions: sorted } });
}

// Does by hand what the browser does elsewhere: a Mac tells a page about the pointer only while its window has the focus.
async function followPointer() {
  const { at, onIcon, clicked } = (!hidden && (await invoke('pointer'))) || {};
  const last = performance.now() - clicked * 1000;
  if (last > clickedAt + 100) { // a new click, and not one on the page
    clickedAt = last;
    // As with a menu, a click elsewhere closes it. The second click of a double click on a notification does not.
    if (!at && !onIcon && last > openedAt + (expanded ? 0 : 1000)) fold();
  }
  const now = [];
  for (let node = at && document.elementFromPoint(...at); node; node = node.parentElement) now.push(node);
  for (const node of pointed) node.classList.toggle('hover', now.includes(node));
  for (const node of now) node.classList.add('hover');
  if (now.length) clearTimeout(timer);
  else if (pointed.length && !folded) startCountdown();
  pointed = now;
}

// Pointing at the cards stops the countdown. Leaving starts it again from the beginning.
document.addEventListener('mousemove', () => clearTimeout(timer));
document.documentElement.addEventListener('mouseleave', () => folded || startCountdown());
if (MAC) {
  setInterval(followPointer, 100);
  document.addEventListener('mousedown', () => (clickedAt = performance.now()), true); // the page may shrink away from it
}
document.getElementById('hide').onclick = () => {
  clearTimeout(timer);
  fold();
};

for (const grip of document.querySelectorAll('.grip')) {
  const side = ['left', 'right'].find((name) => grip.classList.contains(name));
  let fitting = false;
  grip.onpointerdown = ({ button, pointerId, screenX, screenY }) => {
    if (button !== 0) return;
    grip.setPointerCapture(pointerId);
    clearTimeout(timer);
    drag = { x: screenX, y: screenY, from: { ...size, width: panel.offsetWidth, shown: panel.offsetHeight } };
  };
  grip.onpointermove = async ({ screenX, screenY }) => {
    if (!drag || hidden) return;
    const right = screenX - drag.x;
    const down = screenY - drag.y;
    const hangs = document.documentElement.classList.contains('hangs');
    size = resized(drag.from, side ? (side === 'left' ? -right : right) : 0, grip.classList.contains('end') ? (hangs ? down : -down) : 0, screen);
    if (fitting) return; // the pointer moves faster than the window. The last size is still used
    fitting = true;
    for (let done; done !== size && !hidden;) {
      done = size;
      await fit(side);
    }
    fitting = false;
  };
  grip.onlostpointercapture = ({ clientX, clientY }) => {
    drag = undefined;
    localStorage.size = JSON.stringify(size);
    if (!document.elementFromPoint(clientX, clientY)) startCountdown();
  };
}

// VS Code windows report what they show. A plain terminal can't, but Claude puts the session's name in its title.
if (!MAC) setInterval(async () => { // a Mac does not tell other programs' titles
  if (!localHost) return;
  const title = await invoke('foreground_title');
  const session = [...reports.values()].filter(({ host }) => host === localHost).flatMap(({ sessions }) => sessions)
    .find(({ name }) => title.endsWith(` ${name}`) && title.length <= name.length + 3);
  const next = session && sessionOf({ host: localHost, ...session });
  if (viewing.get('foreground')?.[0] !== next) look({ type: 'viewing', connection: 'foreground', host: localHost, sessionId: session?.sessionId });
  // Some agents ask by themselves only once the card lets go.
  for (const [key, { message }] of cards) if (message.held && sessionOf(message) === next) reply(key, { type: 'seen' });
}, 1000);


// Cards move when one arrives or leaves. Don't let Allow slide under a click meant for something else.
panel.addEventListener('click', (event) => {
  if (event.target.closest('button:not(#hide)') && performance.now() - movedAt < 500) {
    event.preventDefault();
    event.stopPropagation();
  }
}, true);

await listen('message', ({ payload }) => receive(payload));
await listen('icon-moved', update);
setInterval(() => { tellWaiting(); update(); }, 60_000); // sessions become idle, and leave the list, without any news
await listen('notification', ({ payload: session }) => {
  const key = notified.get(session)?.key;
  if (cards.has(key)) openSession(key);
  else if (key === session) {
    const waiting = liveSessions().get(session);
    if (waiting?.status === 'waiting') goTo(waiting);
  }
});
await listen('open', () => (MAC && !hidden ? fold() : showEverything())); // a second click closes it, as with a menu
update();
await invoke('ready');
