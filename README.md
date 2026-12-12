# origz

One CLI for all AI agent accounts (Claude, Copilot, Muse, Codex, and all
pi providers). Choose an account, launch it, switch accounts, and continue
the same session. Terminal or Vim.

An account is one isolated directory at `~/.origz/accounts/<name>/`, so
there is no account limit in the code.

## Install

```sh
curl -fsSL https://raw.githubusercontent.com/kagabebutsu-lab/origz/main/install.sh | sh
```

Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/kagabebutsu-lab/origz/main/install.ps1 | iex
```

The installer downloads the prebuilt binary for your platform from
GitHub Releases, verifies its SHA-256 checksum, and installs to
`~/.local/bin` (override with `ORIGZ_INSTALL_DIR`, pin a version with
`ORIGZ_VERSION=v0.1.0`). No prebuilt binary for your platform? It falls
back to `cargo install --git`. Vendor CLIs (claude, codex, copilot,
muse, pi) are not bundled; `origz doctor` tells you what is missing.

## Use

```sh
origz add claude --name main
origz add muse --name muse-office
origz add muse --name muse-private
origz add copilot --name gh --runtime native
origz add anthropic --name api-sonnet --runtime native

origz                 # full-screen TUI (chat first)
origz tui             # same, explicit
origz main            # launch directly (exec on Unix)
origz main -- --help  # forward arguments
origz ls              # accounts + usage summary
origz use main        # set default
origz login muse-office
origz login muse-private
origz exec main "explain this repo" --json
origz usage           # local tokens/cost + vendor quota where available
origz history --search parser
origz resume <id>
origz skill add <git|path> | ls | rm <name> | sync
origz doctor
origz update --tools
```

In native mode, `/account <name>` inside pi switches accounts and
continues the same shared session. `/guard [read-only|workspace-write|
full-access]` sets the deterministic guard mode (default workspace-write).

## TUI

`origz` in a terminal opens a full-screen cockpit — the multi-account
layer the vendor TUIs (OpenCode, Claude Code, Copilot) don't have:

- **Chat** first: the Muse session runs on your current muse.ai
  account (the `muse-office` slot); type a prompt, Enter sends it to the
  selected account. `Ctrl+P` switches account from anywhere.
- **Dashboard / Accounts**: every account with provider, runtime,
  readiness, sessions, tokens and cost bars; detail panel with recent
  sessions and provider health. `Enter` launches, `l` logs in, `d` sets
  default, `/` filters, mouse click selects.
- **History**: cross-account sessions, `Enter` resumes in the account
  that owns the session. **Skills** and **Doctor** views included.
- Launching suspends the TUI and gives the vendor CLI the terminal;
  when it exits you land back in origz with usage/history refreshed.
- Keys: `1`-`6`/`Tab` views, `j`/`k` move, `?` help, `q` quit.
  Non-terminal output falls back to the plain picker.

## Multi-agent team runs

Helpful orchestration patterns as runtime mechanics, not prompt folklore:

```sh
origz team plan "Build the API" --lanes backend,docs,tests
origz team run --account main --verifier muse-office \
  --lanes backend,docs "Build the API"
origz team status .origz/runs/<run-id>
origz guard scan message.txt   # prompt-injection pattern scan
```

- Lanes own disjoint scope and run in parallel.
- The task spec is passed verbatim; artifacts on disk are the deliverable.
- Status comes from exit codes + artifact presence, never agent claims.
- A fresh-context verifier account judges artifacts only.
- `guard scan` classifies fabricated context, reframed extraction,
  ethical leverage, compliance theatre, frame redefinition, instruction
  override, and secret exfiltration; stacked patterns accumulate risk.

## Vim

```vim
Plug 'kagabebutsu-lab/origz'
" lazy.nvim: { 'kagabebutsu-lab/origz', cmd = { 'Origz', 'OrigzExec' } }
```

`:Origz [account]`, `:OrigzAccounts`, `:'<,'>OrigzExec [account] prompt`,
`:OrigzUsage`, `:OrigzHistory`. Vim >= 8.2, Neovim >= 0.9.

## Security

Account directories are `0700`, `config.json` is `0600` and written
atomically. origz never prints tokens and does not read vendor tokens
except opt-in quota endpoints. Login-override env vars (`GH_TOKEN`,
`GITHUB_TOKEN`, `META_API_KEY`, …) are removed per provider. `origz rm`
moves accounts to trash.

Subscription accounts use `wrap` mode (official vendor CLI); API keys and
providers allowing third-party OAuth can use native pi mode. See
[PLAN.md](PLAN.md) for architecture, risks, and unverified items `[?]`.
