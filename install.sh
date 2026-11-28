#!/usr/bin/env sh
# multi-elevenlabs installer
#   curl -fsSL https://raw.githubusercontent.com/suriyadi15/multi-elevenlabs/main/install.sh | sh
#
# Flags:
#   --compile        build a standalone binary (no bun needed at runtime, ~100MB)
#   --bin-dir DIR    install target directory (default: ~/.local/bin)
#   --home DIR       source checkout directory (default: ~/.local/share/multi-elevenlabs)
#   --help
set -eu

REPO_URL="${MEL_REPO_URL:-https://github.com/suriyadi15/multi-elevenlabs.git}"
MEL_HOME="${MEL_HOME:-$HOME/.local/share/multi-elevenlabs}"
BIN_DIR="${BIN_DIR:-$HOME/.local/bin}"
MODE="script"

while [ $# -gt 0 ]; do
  case "$1" in
    --compile) MODE="compile" ;;
    --bin-dir) BIN_DIR="$2"; shift ;;
    --home) MEL_HOME="$2"; shift ;;
    --help|-h)
      sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

say() { printf '  %s\n' "$*"; }
die() { printf '✖ %s\n' "$*" >&2; exit 1; }

printf '\nmulti-elevenlabs installer\n\n'

# --- 1. bun ---------------------------------------------------------------
if ! command -v bun >/dev/null 2>&1; then
  for candidate in "$HOME/.bun/bin/bun" /usr/local/bin/bun /opt/bun/bin/bun; do
    if [ -x "$candidate" ]; then
      PATH="$(dirname "$candidate"):$PATH"
      export PATH
      break
    fi
  done
fi

if ! command -v bun >/dev/null 2>&1; then
  say "bun not found — installing to ~/.bun/bin"
  if ! curl -fsSL https://bun.sh/install | sh >/dev/null 2>&1; then
    die "failed to install bun automatically; install it manually: https://bun.sh"
  fi
  export PATH="$HOME/.bun/bin:$PATH"
  command -v bun >/dev/null 2>&1 || die "bun installed but not on PATH; add ~/.bun/bin to PATH"
fi
BUN_BIN="$(command -v bun)"
say "bun: $("$BUN_BIN" --version) ($BUN_BIN)"

# --- 2. source -----------------------------------------------------------
if [ -f "./package.json" ] && grep -q '"name": *"multi-elevenlabs"' ./package.json 2>/dev/null; then
  SRC_DIR="$(pwd)"
  say "source: $SRC_DIR (local)"
else
  if [ -d "$MEL_HOME/.git" ]; then
    say "source: $MEL_HOME (updating)"
    git -C "$MEL_HOME" pull --ff-only >/dev/null 2>&1 || say "warning: git pull failed, using existing checkout"
  else
    say "source: cloning into $MEL_HOME"
    mkdir -p "$(dirname "$MEL_HOME")"
    git clone --depth 1 "$REPO_URL" "$MEL_HOME" >/dev/null 2>&1 || die "git clone failed ($REPO_URL)"
  fi
  SRC_DIR="$MEL_HOME"
fi

# --- 3. install ----------------------------------------------------------
mkdir -p "$BIN_DIR"

if [ "$MODE" = "compile" ]; then
  say "compiling standalone binary (this takes a moment)"
  ( cd "$SRC_DIR" && "$BUN_BIN" build src/index.ts --compile --minify --outfile "$BIN_DIR/mel" ) \
    || die "compile failed"
else
  cat > "$BIN_DIR/mel" <<EOF
#!/usr/bin/env sh
exec "$BUN_BIN" "$SRC_DIR/src/index.ts" "\$@"
EOF
  chmod +x "$BIN_DIR/mel"
fi
say "installed: $BIN_DIR/mel"

# --- 4. config scaffold --------------------------------------------------
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/multi-elevenlabs"
CONFIG_FILE="$CONFIG_DIR/config.json"
if [ ! -f "$CONFIG_FILE" ]; then
  mkdir -p "$CONFIG_DIR"
  cat > "$CONFIG_FILE" <<'EOF'
{
  "keys": [],
  "host": "127.0.0.1",
  "port": 8787
}
EOF
  say "config: $CONFIG_FILE (add your keys here)"
else
  say "config: $CONFIG_FILE (already exists, left untouched)"
fi

# --- 5. PATH hint --------------------------------------------------------
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *)
    say ""
    say "add this to your shell profile:"
    say "  export PATH=\"$BIN_DIR:\$PATH\""
    ;;
esac

printf '\nnext steps\n'
say "1. export MEL_KEYS=\"main=sk_xxx,backup=sk_yyy\""
say "2. mel keys      # verify the pool loads"
say "3. mel serve     # proxy on http://127.0.0.1:8787"
say "4. mel tts \"hello\" -o hello.mp3"
printf '\n'
