---
name: origz-developer
description: Develop origz (Bun/OpenTUI + Python bridge) without reintroducing known failure modes.
---

# DEVELOPER lens

Architecture: Bun + OpenTUI React UI (`src/app.tsx`), account pool
(`src/pool.ts`), markdown (`src/markdown.tsx`), Python transport bridge
(`bridge/bridge.py`, curl_cffi Chrome fingerprint + Noise XX + protobuf,
ported from nikships/muse-cli MIT). One bridge process, one gateway
connection per account, JSON lines.

Hard rules learned from bugs:
- muse.ai/gateway rejects non-Chrome TLS fingerprints. Never move
  transport to rustls/fetch/native TLS.
- UI thread never blocks: no sync spawn, no network at boot, every
  bridge call has a timeout, Esc cancels busy state.
- OpenTUI textarea is uncontrolled: read `ref.plainText`, clear with
  `setText("")`. Controlled value/onContentChange yields [object Object].
- Browser profile display names come from Chromium `Local State`
  info_cache and Firefox `profiles.ini`, never folder names.
- Panels render structured cards (title/meta/body). Raw JSON in UI is a bug.
- Cookies/tokens: per-account files mode 600, never printed or logged.
- Commits carry no assistant credit; author is kagabebutsu-lab.

Triangulation: every feature passes USER (can Kagabe use it), QA
(evidence checklist), DEVELOPER (no rule above broken) before release.
