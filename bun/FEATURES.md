# Feature matrix vs nikships/muse-cli

| Feature | muse-cli | origz |
|---|---|---|
| Chat main + side chats | yes | yes |
| Login from browser profile | yes | yes, multi-profile picker, multi-account |
| Feed / Goals / Ideas / Tasks / Mail | yes | yes, with management actions |
| Files | list/download | tab + chat attachments note |
| Spaces / Connectors | CLI | tab + CLI |
| Peers / voices / activity / unread / search | CLI | CLI named commands |
| Approvals | F2 picker | F2 + /approvals (list) |
| Command palette | Ctrl+K | Ctrl+K |
| Quote / copy reply | Ctrl+R / copy | Ctrl+Y copy |
| Dictation / voice call | yes | not yet |
| Demo mode | yes | not yet |
| Multi-account pool (Claude/Gemini/Copilot) | no | yes, rotation + failover |
| Gemini web via browser token | no | yes |
| Doctor self-test | no | yes |

Named CLI commands: feed, feed-status, feed-react, feed-prompt, goals,
goal, ideas, idea, idea-exec, tasks, task-runs, task-run, task-pause,
task-resume, task-delete, voices, voice, mail, email-thread,
email-message, peers, peers-status, unread, seen, search,
delete-message, activity, connectors, connector, spaces, space-rename,
approvals, plus raw <method> for all 457 gateway routes.
