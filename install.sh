#!/usr/bin/env sh
# multi-elevenlabs installer
#   curl -fsSL https://raw.githubusercontent.com/suriyadi15/multi-elevenlabs/main/install.sh | sh
#
# Flags:
#   --prefix <dir>     Install directory (default: $HOME/.local/bin)
#   --version <tag>    Release tag to install (default: latest)
#   --from-source      Always build from source (no release download)
#   --binary           Only download a prebuilt binary (never build)
#   --uninstall        Remove the installed binary
#   --no-path          Do not print shell PATH instructions
#   -h, --help         Show this help
set -eu

REPO="suriyadi15/multi-elevenlabs"
BIN_NAME="mel"
ALT_NAME="multi-elevenlabs"
VERSION="latest"
PREFIX="${MEL_PREFIX:-${PREFIX:-$HOME/.local/bin}}"
FROM_SOURCE=0
BINARY_ONLY=0
UNINSTALL=0
SHOW_PATH=1
TMPDIR_MEL=""

log()  { printf '\033[1;36m›\033[0m %s\n' "$*"; }
ok()   { printf '\033[1;32m✔\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31m✖\033[0m %s\n' "$*" >&2; exit 1; }

usage() {
  sed -n '3,16p' "$0" | sed 's/^# \{0,1\}//'
  exit 0
}

cleanup() { [ -n "$TMPDIR_MEL" ] && rm -rf "$TMPDIR_MEL"; }
trap cleanup EXIT INT TERM

while [ $# -gt 0 ]; do
  case "$1" in
    --prefix)     PREFIX="${2:?--prefix needs a directory}"; shift 2 ;;
    --prefix=*)   PREFIX="${1#*=}"; shift ;;
    --version)    VERSION="${2:?--version needs a tag}"; shift 2 ;;
    --version=*)  VERSION="${1#*=}"; shift ;;
    --from-source) FROM_SOURCE=1; shift ;;
    --binary)     BINARY_ONLY=1; shift ;;
    --uninstall)  UNINSTALL=1; shift ;;
    --no-path)    SHOW_PATH=0; shift ;;
    -h|--help)    usage ;;
    *)            die "Unknown option: $1 (try --help)" ;;
  esac
done

if [ "$UNINSTALL" = "1" ]; then
  rm -f "$PREFIX/$BIN_NAME" "$PREFIX/$ALT_NAME"
  ok "Removed $BIN_NAME from $PREFIX"
  exit 0
fi

# ---------- environment detection ----------
case "$(uname -s)" in
  Linux)  OS="linux" ;;
  Darwin) OS="darwin" ;;
  *)      die "Unsupported OS: $(uname -s). Build from source with --from-source on Linux/macOS." ;;
esac

case "$(uname -m)" in
  x86_64|amd64)  ARCH="x64" ;;
  aarch64|arm64) ARCH="arm64" ;;
  *)             die "Unsupported architecture: $(uname -m)" ;;
esac

need_cmd() { command -v "$1" >/dev/null 2>&1 || die "Required command not found: $1"; }

download() { # download <url> <dest>
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 --connect-timeout 15 "$1" -o "$2"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$2" "$1"
  else
    die "curl or wget is required to download files"
  fi
}

TMPDIR_MEL="$(mktemp -d)"
DEST="$TMPDIR_MEL/$BIN_NAME"

# ---------- 1. try a prebuilt release binary ----------
if [ "$FROM_SOURCE" = "0" ]; then
  if [ "$VERSION" = "latest" ]; then
    URL="https://github.com/$REPO/releases/latest/download/$BIN_NAME-$OS-$ARCH"
  else
    URL="https://github.com/$REPO/releases/download/$VERSION/$BIN_NAME-$OS-$ARCH"
  fi

  log "Looking for prebuilt binary ($OS-$ARCH)…"
  if download "$URL" "$DEST" 2>/dev/null; then
    chmod +x "$DEST"
    if "$DEST" version >/dev/null 2>&1; then
      ok "Downloaded prebuilt binary"
    else
      warn "Downloaded file is not a working binary; falling back to source build"
      rm -f "$DEST"
    fi
  else
    [ "$BINARY_ONLY" = "1" ] && die "No prebuilt binary for $OS-$ARCH at $URL"
    warn "No prebuilt binary available — building from source"
  fi
fi

# ---------- 2. build from source ----------
if [ ! -x "$DEST" ]; then
  log "Preparing source…"
  if [ -f "./src/index.ts" ] && [ -f "./package.json" ]; then
    SRC_DIR="$(pwd)"
    ok "Using local checkout at $SRC_DIR"
  else
    need_cmd tar
    TARBALL="$TMPDIR_MEL/source.tar.gz"
    if [ "$VERSION" = "latest" ]; then
      SRC_URL="https://github.com/$REPO/archive/refs/heads/main.tar.gz"
    else
      SRC_URL="https://github.com/$REPO/archive/refs/tags/$VERSION.tar.gz"
    fi
    log "Downloading source…"
    download "$SRC_URL" "$TARBALL" || die "Could not download source from $SRC_URL"
    mkdir -p "$TMPDIR_MEL/src"
    tar -xzf "$TARBALL" -C "$TMPDIR_MEL/src" --strip-components=1 || die "Could not extract source"
    SRC_DIR="$TMPDIR_MEL/src"
  fi

  if ! command -v bun >/dev/null 2>&1; then
    log "Bun not found — installing Bun (required compiler)…"
    need_cmd curl
    curl -fsSL https://bun.sh/install | sh >/dev/null 2>&1 || die "Bun install failed. See https://bun.sh"
    BUN_HOME="${BUN_INSTALL:-$HOME/.bun}"
    PATH="$BUN_HOME/bin:$PATH"
    export PATH
  fi
  need_cmd bun
  log "Compiling standalone binary with Bun $(bun --version)…"
  ( cd "$SRC_DIR" && bun build --compile --minify src/index.ts --outfile "$DEST" >/dev/null ) \
    || die "Build failed"
fi

# ---------- 3. install ----------
mkdir -p "$PREFIX"
install -m 755 "$DEST" "$PREFIX/$BIN_NAME" 2>/dev/null || {
  cp "$DEST" "$PREFIX/$BIN_NAME" && chmod 755 "$PREFIX/$BIN_NAME"
}
ln -sf "$BIN_NAME" "$PREFIX/$ALT_NAME" 2>/dev/null || true

VERSION_OUT="$("$PREFIX/$BIN_NAME" version 2>/dev/null || echo unknown)"
ok "Installed $BIN_NAME $VERSION_OUT → $PREFIX/$BIN_NAME"

case ":$PATH:" in
  *":$PREFIX:"*) ;;
  *)
    if [ "$SHOW_PATH" = "1" ]; then
      warn "$PREFIX is not in your PATH. Add this to your shell profile:"
      printf '\n    export PATH="%s:$PATH"\n\n' "$PREFIX"
    fi
    ;;
esac

printf '\nNext steps:\n'
printf '  %s keys add sk_first_key sk_second_key\n' "$BIN_NAME"
printf '  %s serve\n' "$BIN_NAME"
printf '  %s tts "Halo dunia" -o hello.mp3\n\n' "$BIN_NAME"
printf 'Docs: https://github.com/%s\n' "$REPO"
