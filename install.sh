#!/bin/sh
# origz installer: curl -fsSL https://raw.githubusercontent.com/kagabebutsu-lab/origz/main/install.sh | sh
set -eu

REPO="kagabebutsu-lab/origz"
INSTALL_DIR="${ORIGZ_INSTALL_DIR:-$HOME/.local/bin}"
VERSION="${ORIGZ_VERSION:-latest}"

os="$(uname -s)"
arch="$(uname -m)"
case "$os:$arch" in
  Linux:x86_64|Linux:amd64) target="x86_64-unknown-linux-gnu" ;;
  Linux:aarch64|Linux:arm64) target="aarch64-unknown-linux-gnu" ;;
  Darwin:x86_64) target="x86_64-apple-darwin" ;;
  Darwin:arm64) target="aarch64-apple-darwin" ;;
  *)
    echo "origz: no prebuilt binary for $os/$arch; building from source with cargo" >&2
    command -v cargo >/dev/null 2>&1 || { echo "install Rust first: https://rustup.rs" >&2; exit 1; }
    cargo install --git "https://github.com/$REPO" --root "$HOME/.local" origz
    echo "origz installed to $HOME/.local/bin/origz"
    exit 0
    ;;
esac

asset="origz-$target.tar.gz"
if [ "$VERSION" = "latest" ]; then
  base="https://github.com/$REPO/releases/latest/download"
else
  base="https://github.com/$REPO/releases/download/$VERSION"
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
echo "downloading $asset ($VERSION)…"
curl -fsSL "$base/$asset" -o "$tmp/$asset"
if curl -fsSL "$base/$asset.sha256" -o "$tmp/$asset.sha256" 2>/dev/null; then
  (cd "$tmp" && \
    if command -v sha256sum >/dev/null 2>&1; then sha256sum -c "$asset.sha256";
    elif command -v shasum >/dev/null 2>&1; then shasum -a 256 -c "$asset.sha256";
    else echo "origz: no sha256 tool, skipping checksum" >&2; fi)
fi
tar -xzf "$tmp/$asset" -C "$tmp"
mkdir -p "$INSTALL_DIR"
install -m 0755 "$tmp/origz" "$INSTALL_DIR/origz" 2>/dev/null || {
  cp "$tmp/origz" "$INSTALL_DIR/origz" && chmod 0755 "$INSTALL_DIR/origz";
}
echo "origz installed to $INSTALL_DIR/origz"
"$INSTALL_DIR/origz" --version || true
case ":$PATH:" in
  *":$INSTALL_DIR:"*) ;;
  *) echo "add $INSTALL_DIR to your PATH, then run: origz" ;;
esac
