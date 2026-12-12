# origz (Bun rewrite)

Multi-account terminal client for your personal muse.ai agent(s).
Protocol ported manually from nikships/muse-cli (MIT): Chrome-fingerprint
HTTPS auth (curl_cffi), WebSocket + Noise XX, protobuf envelopes,
457-method route table. UI is Bun + OpenTUI React; transport runs in a
small Python bridge kept alive per process, so the gateway connection is
established once, not per action.

## Install

    curl -fsSL https://raw.githubusercontent.com/kagabebutsu-lab/origz/main/bun/install.sh | sh
    origz

Requires python3 3.10+ (bridge deps auto-install into
~/.origz/bridge-venv on first launch). Bun auto-installs if missing.

## Login (multiple browser profiles)

Log in at muse.ai in any browser profile (Firefox, or
Chrome/Brave/Arc/Edge on macOS). In origz press Ctrl+L: every profile
with a live muse.ai login is listed; pick with arrows/number/click,
Enter imports. Each account slot holds its own login:
`/add muse muse-private`, `/account muse-private`, Ctrl+L, pick the
other profile.

## Keys

Ctrl+L login · Tab chats sidebar (j/k, Enter, click) · Ctrl+N new side
chat · Alt+1..7 Chat/Feed/Goals/Ideas/Tasks/Mail/Files · click header
tabs · /login /add /account /new /main /threads · F1 help ·
Ctrl+C clear/quit

## CLI

`origz auth list|export [--profile x]`, `status`, `threads`, `history`,
`send <text>`, `feed|goals|ideas|tasks|mail|spaces`,
`raw <method> [json]`, `add <provider> <name>`, `ls`, all with
`--account <name>`.
