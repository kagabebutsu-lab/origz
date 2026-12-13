# origz

One terminal app for all your AI agent accounts: Muse (your personal
muse.ai agent), Claude, Gemini, Copilot, Codex, and Gemini web.
Bun + OpenTUI UI; a small Python transport bridge speaks to the Muse
gateway (Chrome-fingerprint HTTPS, Noise XX, protobuf envelopes —
protocol ported from nikships/muse-cli, MIT).

## Install

    curl -fsSL https://raw.githubusercontent.com/kagabebutsu-lab/origz/main/bun/install.sh | sh
    origz doctor
    origz

Requires python3 3.10+ (bridge deps auto-install once into
`~/.origz/bridge-venv`). Bun auto-installs if missing. Vendor CLIs are
not bundled: install `claude`, `gemini`, `copilot`, and/or `codex`
yourself for those providers; `origz doctor` tells you what is missing
and verifies each login with a real one-word probe.

## Accounts and login

An account is an isolated directory at `~/.origz/accounts/<name>/`.
There is no account limit in the code.

Ctrl+A manages accounts from any view: `a` opens an add form inside
the popup (Tab/←/→ picks the provider, type the name, Enter saves,
Esc returns; validation errors stay in the form), `e` renames with the
same form, `d` removes (press twice; folder moves to
`~/.origz/trash`), `l` logs in the highlighted account, `*` sets
default, Enter switches. Ctrl+L logs in the active account:

- **muse / gemini-browser** — pick a browser profile (real profile
  names shown; Firefox anywhere, Chrome/Brave/Arc/Edge/Chromium on
  macOS and Linux, best-effort on Windows). The session cookies for
  that profile are copied into the account folder, mode 600.
- **claude / gemini / copilot / codex** — the vendor CLI's official
  login runs in this terminal with an isolated config dir per account
  (`CLAUDE_CONFIG_DIR`, `GEMINI_HOME`, `COPILOT_HOME`, `CODEX_HOME`).
  API-key environment variables are scrubbed so accounts cannot
  silently share one key.

## Agentic workspace

`/workspace /path/to/project` points origz at a local folder (or
`origz workspace <path>`, `/workspace off` clears). Gemini and Muse
then receive the project tree and host-read relevant files, and can
call local tools — list, read, search, write, run — in a loop, guarded
to that folder. Pool CLIs run with the workspace as their cwd.

## Pool, rotation, failover

Claude, Gemini, Copilot, and Codex accounts form a pool. Sends rotate
(round-robin, least-used, or failover strategy), fail over to the next
account on rate limits — including Claude's "session limit" message,
even with exit code 0 — cool limited accounts down (vendor reset hints
are honored), and fail over across platforms when a whole provider is
out. Conversation context is saved per account and survives restarts.
`/pin` locks sends to the selected account. Esc really cancels: the
vendor process is killed. Usage percentages are each account's share
of recorded pool sends, not vendor quota.

Gemini web accounts fail over between each other, keep capped context,
and stream replies into the chat as they arrive (Esc cancels). Sends go
through your real browser profile via CDP so the account matches your
login; cookie replay and anonymous mode are fallbacks.

## Keys

Ctrl+A accounts · Ctrl+L login · Ctrl+K command palette · F2 approvals
(`a` approve, `x` deny, press twice) · F1 help (j/k scrolls) ·
Tab chats sidebar (muse) · Ctrl+N new side chat · Alt+1..9 sections ·
Enter send · Shift+Enter newline · Ctrl+Y copy reply · Ctrl+C clear,
again to quit · Esc cancel/back.

Panels (Feed, Goals, Ideas, Tasks, Mail, Files, Spaces, Connectors)
support j/k, Enter for detail, `d` delete (twice), `r` refresh,
Feed `l` like, Ideas `x` execute (twice), Tasks `p` pause / `u` resume
/ Enter run (twice).

Slash commands: `/login /add /account /default /remove /rename /new
/main /threads /search /export /approvals /pool /pin /theme /clear
/help` plus panel names. `/theme` toggles light/dark
(`ORIGZ_THEME=light` starts light).

## CLI

    origz doctor | login [account] | auth list|export [--profile x]
    origz add <provider> <name> | rm <name> | rename <old> <new> | use <name> | ls
    origz status | threads | history [--all] | send <text> | exec <account> <prompt>
    origz pool status|strategy <s>|send <provider> <prompt>
    origz feed|goals|ideas|tasks|mail|spaces|connectors|peers|voices|activity|search|approvals
    origz usage | resume <account> | guard scan <text|file> | skills
    origz raw <method> [json] | update | --version
    [--account <name>] [--json] on any command

Providers: `muse claude gemini copilot gemini-browser codex`.
There is no `chatgpt` provider; Codex is the official ChatGPT-account
route. Unknown providers and invalid account names are rejected.

## Security

- Browser session cookies are copied from the profile you pick into
  `~/.origz/accounts/<name>/*-cookies.txt` (mode 600) and sent only to
  muse.ai / gemini.google.com. Gemini copying is limited to the
  Google session cookies Gemini needs; rotated cookies are refreshed
  from response headers.
- Delete an account (Ctrl+A, `d` twice) to move its folder to trash,
  or delete the cookie files; signing out in the browser invalidates
  the session. origz never prints tokens or cookies.
- Gemini web uses an unofficial internal endpoint with your browser
  session. Google can change it or restrict the account at any time;
  for important accounts prefer the Gemini CLI or an API key.
- Copilot is never run with `--allow-all-tools`. Codex runs with a
  read-only sandbox. Config writes are atomic; a corrupt config is
  backed up before repair, never silently discarded.

## Troubleshooting

- `origz doctor` first: it checks runtimes, browser profiles, every
  account's real login, duplicate Muse slots, and pool state.
- Gemini web errors include the first 300 characters of Google's
  response and save a sanitized log under `~/.origz/logs/`.
- "no muse.ai login in any browser profile": sign in at muse.ai in
  that browser, then Ctrl+L. Each profile is a different account.
- Two muse slots warning about the same VM: both imported the same
  profile. Log one in from another profile.
- Pool account "needs login": run `origz login <account>`; it rejoins
  rotation after the next successful send.
- Recover a removed account from `~/.origz/trash/`.

## Uninstall

    rm -rf ~/.local/share/origz ~/.local/bin/origz ~/.origz

## Known limits

No dictation/voice call, no Muse streaming token rendering, no file upload
in chat, no model picker for Gemini web, and no Grok/DeepSeek/
OpenRouter/Ollama providers yet. See FEATURES.md for the honest matrix.
