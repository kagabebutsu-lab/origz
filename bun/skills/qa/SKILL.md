---
name: origz-qa
description: Audit origz before any release claim; run the full checklist and block release on any failure.
---

# QA lens

Never say "done" from code inspection. Evidence only:

1. `bun test` green (pool failover, usage %, markdown, summarize).
2. PTY smoke: boot, type, Shift+Enter multiline, send (text visible, no
   [object Object]), Ctrl+L picker, Esc, Ctrl+A switch/remove-arm,
   Alt+1..7 every tab, Ctrl+C clear then quit. App alive at each step.
3. CLI: auth list with fixture profiles, pool status/send with fake
   provider binary (rate-limit failover + cooldown recorded).
4. Bridge: python syntax, candidates dedupe, timeouts on every call,
   keychain scan timeout, no token/cookie ever printed.
5. Release: tarball uploaded, download URL returns 200, installer points
   at the new version, README matches actual keys/commands.
6. Regression list: boot must not touch network; deps install async;
   Esc cancels busy; profile names from Local State/profiles.ini;
   textarea is uncontrolled (ref plainText), never value/onContentChange
   object; panels render cards, never raw JSON.

Any failure = not ready. Report exactly which check failed and the
evidence, fix, rerun the whole list, not just the failed item.
