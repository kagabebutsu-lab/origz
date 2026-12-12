# Changelog

## v2.0.0 — 2026-12-13

Full audit fix release, driven by an independent test report.

- Accounts: provider/name validation everywhere (`/help` can no longer
  become an account), Esc really cancels add/rename, corrupt config is
  backed up before repair, rename moves the account folder, duplicate
  names rejected, remove confirms and trashes the folder, default
  switching in app and CLI, `origz login`, login state for every
  provider, duplicate Muse slot warning.
- Gemini web: line-based reply parser (replies containing `]]` work),
  pool CLI sends through the bridge instead of opening a browser,
  context + failover between accounts, cookie minimization and
  refresh, Firefox and Linux Chromium profiles.
- Muse panels: Feed/Ideas/Connectors cards render real data, exact
  route parameters (`job_id`, `ideaCardId`, `thread_id`,
  `approval_id`), confirmations for delete/run/execute/approve,
  Files list + read, approvals approve/deny, search as cards,
  friendly Muse Mail error, `/main` loads history, concurrent bridge
  requests so panels load while Muse answers.
- Pool: conversation context per account, Claude session-limit
  detection (including exit code 0), vendor reset hints, no
  `--allow-all-tools` for Copilot, pin/preferred account, real Esc
  cancellation, cross-platform failover, cooling accounts are skipped,
  needs-login marking, API-key env scrubbing, race-safe usage counts,
  honest "share of sends" usage labels.
- Codex provider: official login, isolated `CODEX_HOME`, read-only
  sandbox exec. `chatgpt` is rejected with guidance.
- UI: links render cleanly, narrow-terminal header/footer, wrapped
  code, Ctrl+C clears input, scrollable help, markdown tables /
  checkboxes / nested lists / strikethrough / H4-H6, Alt+8/9,
  selectable Ctrl+K palette, account switching loads that account's
  own transcript, pool accounts no longer see the Muse sidebar,
  distinct Pool/Usage tabs, light theme.
- Doctor verifies real logins (including Codex and Gemini web),
  `--version`/`--help`/`update`, clean CLI errors, 18 automated tests
  covering accounts, config repair, failover, parser, and panels.
