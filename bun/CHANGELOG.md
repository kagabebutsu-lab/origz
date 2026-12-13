# Changelog

## v2.3.0 — 2026-12-13

- Agentic workspace: `/workspace /path/to/project` (or
  `origz workspace <path>`). Gemini and Muse receive the project tree
  plus host-read relevant file contents, and can call local tools
  (list/read/search/write/run) in a loop, path-guarded to the folder.
  Pool CLIs (Claude/Gemini/Copilot/Codex) run with the workspace as
  cwd; Codex gets workspace-write sandbox there.
- Gemini CDP transport copies a minimal profile (no Brave singleton
  lock) and logs the exact failure reason for diagnosis.

## v2.2.0 — 2026-12-13

- Gemini web now sends through the real browser profile via CDP
  (headless Brave/Chrome/Arc/Edge with the profile you picked at
  Ctrl+L), so the account matches your login instead of falling back
  to anonymous. Re-run Ctrl+L once after updating so origz records
  which profile the account came from. Fallback chain: browser
  profile, cookie session, anonymous.

## v2.1.6 — 2026-12-13

- Gemini verified end-to-end from a clean VM: the modern payload gets
  HTTP 200 and a real reply anonymously, while a replayed device-bound
  Chromium session gets the empty 400. When the authenticated attempt
  is rejected (or no SNlM0e token), origz now retries anonymously so
  chat works; doctor marks the anonymous fallback explicitly.

## v2.1.5 — 2026-12-13

- Gemini StreamGenerate now sends the `Authorization: SAPISIDHASH`
  header derived from the SAPISID cookie. Complete cookies and tokens
  without it still got an empty 400.

## v2.1.4 — 2026-12-13

- Gemini cookie set completed: `__Secure-1PAPISID`,
  `__Secure-3PAPISID`, `__Secure-3PSIDCC`, and `COMPASS` were being
  dropped during profile import. Re-import with Ctrl+L after updating.

## v2.1.3 — 2026-12-13

- Doctor prints the sanitized Gemini diagnostic log inline on failure
  and hints at device-bound Chromium sessions (use a Firefox profile).

## v2.1.2 — 2026-12-13

- Gemini web still returned an empty 400 with raw Cookie-header
  requests. Requests now go through a curl_cffi session with a real
  cookie jar (`.google.com`, secure) and the chrome145 fingerprint,
  account language from `TuX5cc`, `_reqid` in the web client's range,
  and cookie rotation/persistence through the same session.

## v2.1.1 — 2026-12-13

- Gemini web 400 with empty body: the old Bard `[[text], None, None]`
  f.req format is rejected by the current endpoint. Requests now use
  the modern 81-slot inner array (message, language, metadata,
  streaming flag, turn index, request UUID at index 59) with the
  matching `x-goog-ext-525005358-jspb` header, rotate
  `__Secure-1PSIDTS` via RotateCookies (throttled), and log request
  diagnostics (param/token presence, cookie names, sizes, response
  headers) so an empty-body error is still debuggable.

## v2.1.0 — 2026-12-13

- Ctrl+A add/rename is now a form inside the account popup: works from
  any view, provider picker visible, any letters can be typed into the
  name, validation errors keep the form open, Ctrl+A while open no
  longer falls into add, new account is highlighted with Enter switch /
  `l` login. Palette lists `/add` for every provider. Shared
  `addAccount()`/`renameAccount()` validation across form, slash
  commands, and CLI, with unit tests.
- Gemini web: StreamGenerate now sends the web UI's `bl`, `f.sid`,
  `hl`, `_reqid`, `rt=c` params and `X-Same-Domain`/`Origin` headers;
  error responses show a sanitized body excerpt and are logged to
  `~/.origz/logs/`; cookie names are deduplicated; context prompts are
  capped at 12k characters; replies stream as partial bubbles and Esc
  cancels the stream.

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
