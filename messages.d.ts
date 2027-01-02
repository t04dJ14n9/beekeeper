// What the widget, the local extension and the host half send each other: one JSON object per line. See docs/DESIGN.md.

export type Agent = 'codex' | 'cursor'; // none: Claude

export interface Question {
  header?: string;
  question: string;
  multiSelect?: boolean;
  options: { label: string; description?: string }[];
}

interface CardBase {
  id: string;
  host: string;
  sessionId: string;
  project: string;
  title: string;
  agent?: Agent;
}

export type Card = CardBase & (
  | { type: 'finished'; prompt?: string; text: string } // prompt: the start of what the user last sent, on one line
  | { type: 'question'; questions: Question[]; held?: boolean; openOnly?: boolean }
  // held: the agent waits for this card before it asks by itself. openOnly: it asks already, so the card only leads there.
  | { type: 'permission'; tool: string; detail: string; held?: boolean; openOnly?: boolean }
);

export interface SessionReport {
  sessionId: string;
  name: string;
  project: string;
  status: string;
  agent?: Agent;
  app?: string;
  pid: number;
  updatedAt?: number; // when its status last changed. Not from a host half before 0.15, and neither are the next two
  cwd?: string;
  entrypoint?: string; // Claude only
}

/** What is needed to resume a session. */
export type Resumable = Pick<SessionReport, 'cwd' | 'agent' | 'app' | 'entrypoint'>;

/** From the host half, through the local extension or standalone.js. */
export type HostMessage =
  | Card
  | { type: 'open'; host: string; ids: string[] }
  | { type: 'withdraw'; host: string; id: string }
  | { type: 'sessions'; host: string; sessions: SessionReport[] }
  // A possible sidebar quiets only a completion. It never counts as proof that the user saw the chat.
  | { type: 'viewing'; host: string; sessionId: string | null; sessionIds?: string[]; shown?: string[]; sidebar?: string } // all of them, the first one also alone, for a widget before 0.15.8. `shown` stays while another program is in front
  | { type: 'alive' } // now and then, to find out whether the widget can still be reached
  | { type: 'not here'; host: string; sessionId: string }; // in reply to `reveal`: this window does not show that session

export type ToWidget =
  | HostMessage
  | { type: 'hello'; token: string | undefined }
  | { type: 'config'; foldAfterSeconds: number; sound: boolean; showIcon: boolean; notifications: 'system' | 'vscode'; folder?: string }
  | { type: 'focused'; process: number }
  | { type: 'raise'; process: number; handle?: number; name?: string }
  | { type: 'local'; host: string }
  | { type: 'show' } // open the list of sessions
  | { type: 'clicked'; host: string; id?: string; sessionId: string; title: string } // Open, on the notification of a `notify`
  | { type: 'dismissed'; key: string } // user closed the VS Code notification, so don't transfer it when the window closes
  | { type: 'hold'; hold: boolean };

/** A session as VS Code lists it. */
export interface ListedSession {
  host: string;
  sessionId: string;
  title: string;
  from: string; // agent, project and host
  status: 'waiting' | 'finished' | 'busy' | 'active' | 'idle' | 'closed'; // active: did something in the last hours
}

/** What the user did on a card or in the list. */
export type Reply =
  | { type: 'answer'; host: string; id: string; answers: Record<string, string> }
  | { type: 'decision'; host: string; id: string; allow: boolean }
  | { type: 'reveal'; host: string; sessionId: string; id?: string; attach?: boolean; session?: Resumable } // attach: no window shows it, so open it here from tmux or resume it
  | { type: 'dismiss'; host: string; id: string }
  | { type: 'seen'; host: string; id: string }; // a held card, by a user who is at the session itself

export type FromWidget =
  | Reply
  | { type: 'quit' }
  | { type: 'window'; handle: number }
  | { type: 'notify'; host: string; id?: string; sessionId: string; title: string; subtitle: string; body: string; stays: boolean } // to one window only. No id: a session without a card
  | { type: 'unnotify'; host: string; sessionId: string }
  | { type: 'open folder'; cwd: string; folder?: string } // to one window: no window of that computer is open. folder: of the last one there
  | { type: 'nowhere'; text: string } // to one window: the session that the user picked cannot be opened
  | { type: 'list'; sessions: ListedSession[] } // every session, whenever something changes
  | { type: 'not raised' };

/** What reaches the host half. The local extension adds the last two itself. */
export type ToHost = Reply | { type: 'quit' } | { type: 'connected' } | { type: 'closed' };
