# Supporting other agents

What each agent's hooks allow, from its docs and source on 2026-12-23. **Only Claude Code, Codex and Cursor CLI are built and tested.** Capture one real run of any other agent before relying on this table.

| Agent | Result text when finished | Allow or deny from a card | Work needed |
|---|---|---|---|
| Claude Code | Yes | Yes | Done |
| Codex | Yes | Yes | Done |
| Cursor CLI | Yes | No | Done, interactive mode only |
| [CodeBuddy](https://www.codebuddy.cn/docs/cli/hooks) | Yes | Yes | Small: Claude's hook format, in `~/.codebuddy/settings.json` |
| [Qwen Code](https://github.com/QwenLM/qwen-code/blob/main/docs/users/features/hooks.md) | Yes | Yes | Small: Claude's hook format, in `~/.qwen/settings.json` |
| [Copilot CLI](https://docs.github.com/en/copilot/reference/hooks-reference) | From the transcript | Yes, but it may also ask about calls already allowed | Medium: own answer format |
| [Kiro CLI 3](https://kiro.dev/docs/hooks/types/) | Not documented | Yes | Medium: own config format |
| [opencode](https://opencode.ai/docs/build/plugins/server) | Yes | Yes | Larger: a plugin, not a hook command |
| [Grok Build](https://docs.grok.com/build/features/hooks.md) | Yes | No, only "go to the terminal" | Medium: own field names |
| [Factory Droid](https://docs.factory.com/reference/hooks-reference.md) | From the transcript | Only for every call, not just those that need approval | Small without approvals |
| [Antigravity `agy`](https://antigravity.google/docs/hooks?tab=cli) | From the transcript | Only for every call | Medium: own format, no session-end event |
| [Amp](https://ampcode.com/manual/plugin-api) | Yes | Only for every call | Larger: a plugin |
| [Gemini CLI](https://github.com/google-gemini/gemini-cli/blob/main/docs/hooks/reference.md) | Yes | No | Medium: own event names, timeouts in milliseconds |

## Adding one

An adapter lives in `extension-host/src/hook.ts`. It needs a session id, a folder, a way to find the agent's process, and the events for "prompted", "finished" and "ended". `remember`, `finish`, `clear` and `forget` do the rest. See `cursor()` for the shortest example.

- **Approvals:** most agents show their own prompt only after the hook ends. Hold the request the way `codex()` does, and let go when the user looks at the session.
- **Double cards:** Grok Build also reads `~/.claude/settings.json` and `~/.cursor/hooks.json`, and Copilot CLI reads a project's `.claude/settings.json`. The Claude part of the hook ignores sessions that Claude itself does not list.
- **Output:** print nothing unless there is an answer. Some agents add a hook's output to the conversation.
