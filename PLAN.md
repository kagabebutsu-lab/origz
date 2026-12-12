# origz: plan

One CLI for all AI agent accounts (Claude, Copilot, Muse, Codex, and all pi providers).
Choose an account, launch it, switch accounts, and continue the same session. It can be used
from the terminal or Vim.

Progress is in [PROGRESS.md](PROGRESS.md). Part-specific skills are in `.claude/skills/`.
Vendor research results are in `docs/research/` (unverified items are marked `[?]`).

## Research integration (helpful patterns, not folklore)

- **Bordair pattern research** (r/PromptEngineering): fabricated context,
  reframed extraction, and ethical leverage exploit helpfulness/compliance.
  origz answers with a deterministic guard outside the model loop
  (`origz guard scan`, `pi-ext/guard.ts`), authoritative state on disk, and
  no secrets in agent context. Helpfulness without a gate is optimised
  compliance, so authorization is never negotiated in chat.
- **Escalation chains + evidence first** (r/PromptEngineering research
  agent): explicit fallback steps, artifacts before summaries, countable
  subtasks instead of "go deeper". Applied in `origz team` lane specs.
- **Local multi-agent failure data** (r/LocalLLaMA): tool-format errors,
  context drift, cascade failure when a planner trusts a failed sub-agent.
  Applied as structured envelopes/checkpoints and status from exit codes +
  artifact presence, never agent claims.
- **Orchestration patterns** (Google Cloud / X): builder+verifier
  separation, parallel lanes only when ownership is disjoint, Best-of-N
  only with an automatic eval, council for open-ended design, specialist
  reviewers. `origz team run` implements lanes + fresh verifier.
- **Workflow vs agent** (Anthropic) and **12-Factor Agents**: most of origz
  is deterministic workflow code; models decide only at bounded points.
  Own prompts/context/control flow; tool calls are JSON interpreted by code;
  small focused agents; stateless state on disk (replay/resume).

## Decisions

D1 Two runtimes per account: `wrap` (official vendor CLI with account-owned
config dir) and `native` (pi with `PI_CODING_AGENT_DIR` + shared sessions).
Subscription accounts use wrap; API/third-party-OAuth providers may use native.

D2 Do not rewrite the agent harness; use pi for native mode. origz is the
account manager, launcher, usage/history/skills aggregator, pi-extension
provider, guard/team runtime, and Vim plugin.

D3 Provider table as data in `src/providers.rs` (claude, codex, copilot,
muse, pi). Muse isolation uses XDG dirs + undocumented
`TBH_CREDENTIAL_BACKEND=file` `[?]`; `origz doctor` warns when auth.json has
no provider. Muse setup mirrors `~/.config` and `~/.local/share` entries
(except `muse/`) as symlinks so git/gh keep working.

D4 Native sessions shared at `~/.origz/sessions`; `/account <name>` writes a
switch request and the native launch loop reruns pi with `--session <id>`.

D5 Single Rust binary (edition 2024), clap + serde. Direct launch exec()s on
Unix; picker/native loops spawn and wait. Never SIG_IGN.

## Layout, commands, usage/history, skills, Vim, distribution, security

Implemented as specified in the original plan: `~/.origz` layout, atomic
0600 config, 0700 account dirs, add/ls/use/rm/exec/usage/history/resume/
skill/doctor/update, shared `~/.agents/skills` with symlink sync for Claude
and pi, Vim runtime files at repo root, cargo-dist release configuration,
trash instead of permanent deletion, per-provider env unset lists.

## Phases

F0 foundation, F1 accounts+wrap, F2 native+guard/notify/usage extensions,
F3 usage/history, F4 skills, F5 Vim, F6 release config: implemented.
Publishing (GitHub repo, Homebrew tap, crates.io) needs the owner's
accounts and is not done by this repo alone.

## Risks

Unofficial quota endpoints may change (local fallback always shown);
subscription OAuth ToS (subscriptions use wrap); Muse multi-account
depends on undocumented env `[?]` and needs a two-account OAuth test on a
real machine; Copilot session sync is never changed silently; pi extension
API may change (pin pi version); Windows has no exec() and symlink copy
fallback is used.
