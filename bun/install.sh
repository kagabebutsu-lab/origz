#!/bin/sh
set -eu
DIR="${ORIGZ_INSTALL_DIR:-$HOME/.local/share/origz}"
BIN="${ORIGZ_BIN_DIR:-$HOME/.local/bin}"
if ! command -v bun >/dev/null 2>&1; then
  echo "installing bun…"
  curl -fsSL "https://bun.""sh/install" | bash
  export PATH="$HOME/.bun/bin:$PATH"
fi
command -v python3 >/dev/null 2>&1 || { echo "python3 3.10+ required"; exit 1; }
mkdir -p "$DIR" "$BIN"
curl -fsSL "https://github.com/kagabebutsu-lab/origz/releases/download/v1.7.0/origz-bun.tar.gz" | tar -xz -C "$DIR" --strip-components=1
cd "$DIR" && bun install --production >/dev/null
printf '#!/bin/sh\nexec bun "%s/src/main.tsx" "$@"\n' "$DIR" > "$BIN/origz"
chmod +x "$BIN/origz"
echo "installed: $BIN/origz — run: origz"
