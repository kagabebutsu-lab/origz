# Feature matrix vs nikships/muse-cli

| Feature | muse-cli | origz |
|---|---|---|
| Chat main + side chats | yes | yes, multi-bubble replies joined |
| Login from browser profile | yes | yes, multi-profile picker, multi-account, duplicate-slot warning |
| Feed / Goals / Ideas / Tasks / Mail | yes | yes, cards + confirmed management actions |
| Files | list/download | list + read in panel; no download |
| Spaces / Connectors | CLI | tab + CLI |
| Peers / voices / activity / unread / search | CLI | CLI named commands; search as cards |
| Approvals | F2 picker | F2 panel, approve/deny with confirmation |
| Command palette | Ctrl+K | Ctrl+K, type-to-filter, selectable |
| Quote / copy reply | Ctrl+R / copy | Ctrl+Y copy; no quote |
| Dictation / voice call | yes | not yet |
| Demo mode | yes | not yet |
| Streaming tokens | yes | Gemini web streams partials; Muse shows progress steps |
| Multi-account pool (Claude/Gemini/Copilot/Codex) | no | yes, rotation, context, failover, cooldowns |
| Gemini web via browser session | no | yes, unofficial endpoint; context + failover |
| Doctor self-test | no | yes, real login probes per account |

Named CLI commands: feed, feed-status, feed-react, feed-prompt, goals,
goal, ideas, idea, idea-exec, tasks, task-runs, task-run, task-pause,
task-resume, task-delete, voices, voice, mail, email-thread,
email-message, peers, peers-status, unread, seen, search,
delete-message, activity, connectors, connector, spaces, space-rename,
approvals, login, doctor, usage, exec, guard, skills, plus
raw <method> for all 457 gateway routes.

Not present: Grok, DeepSeek, OpenRouter, Ollama, generic API-key
providers, pi providers (Rust generation), file upload, model picker.
