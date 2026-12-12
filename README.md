# origz

One terminal app for all your AI agent accounts: Muse (your personal
muse.ai agent), Claude, Gemini, Copilot, Codex, and Gemini web.
Each account is an isolated directory at `~/.origz/accounts/<name>/`;
there is no account limit in the code. Pool providers rotate accounts
with context, failover on rate limits, and cooldowns.

## Install

```sh
curl -fsSL https://raw.githubusercontent.com/kagabebutsu-lab/origz/main/bun/install.sh | sh
origz doctor
origz
```

The root `install.sh` delegates to the same Bun installer. Requires
python3 3.10+; Bun auto-installs if missing. Vendor CLIs (`claude`,
`gemini`, `copilot`, `codex`) are not bundled — `origz doctor`
verifies each login with a real probe and tells you what is missing.

## Use

```sh
origz add muse muse-office
origz add claude claude-kantor
origz add codex codex-main
origz login claude-kantor
origz                 # full-screen TUI
origz doctor          # full self-test, real login probes
origz pool send claude "explain this repo"
origz exec codex-main "review the diff" --json
origz ls              # accounts, providers, login state
```

In the TUI: Ctrl+A accounts (add/edit/remove/default/switch),
Ctrl+L login (browser-profile picker for muse and Gemini web, vendor
login for pool providers), Ctrl+K command palette, F2 approvals,
Alt+1..9 panels (Chat, Feed, Goals, Ideas, Tasks, Mail, Files,
Spaces, Connectors), Tab side chats, `/pin` locks pool sends to one
account, Esc cancels work for real.

Full guide, security notes, and troubleshooting: [bun/README.md](bun/README.md).
Honest feature matrix: [bun/FEATURES.md](bun/FEATURES.md).
Changes: [bun/CHANGELOG.md](bun/CHANGELOG.md).

## Generations

The current product is the Bun/OpenTUI app in [`bun/`](bun/). The Rust
implementation in `src/` (v0.1.0–v0.3.1, with pi providers, team runs,
and the Vim plugin in `plugin/`) is legacy: it is no longer installed
by the default installer. Its installer is preserved as
`install-rust-legacy.sh` for anyone who still needs it. Both
generations share `~/.origz/accounts/`, so do not run them against the
same account slots at the same time.

## Security

Session cookies copied from a browser profile you pick live in the
account folder at mode 600 and are sent only to muse.ai /
gemini.google.com. Gemini web uses an unofficial internal endpoint;
prefer the Gemini CLI for important accounts. Copilot never runs with
`--allow-all-tools`; Codex runs read-only. Config writes are atomic
and a corrupt config is backed up before repair. Details in
[bun/README.md](bun/README.md#security).
