#!/bin/sh

set -eu

HOST="__FOXWARM_DEFAULT_BASE_URL__"
PAIRING=""
AUTH_TOKEN=""
NODE_ID="node-$(hostname 2>/dev/null || echo foxwarm-node)"
STATE_DIR="./data"
SOURCE_DIR="./foxwarm-node"
AUTO_APPROVE=""
TIMEOUT=""
NODE_BIN=""

usage() {
  cat <<'EOF'
Usage:
  curl -fsSL http(s)://master/node/run-interactive.sh | bash -s -- \
    --pairing=PAIRING_TOKEN \
    --node-id=macbook

cli-node TUI — connect to Foxwarm, confirm tool calls, and talk to bound sessions.

The script defaults `--host` from the URL used to fetch `/node/run-interactive.sh`.
Pass `--host=...` only when the node should connect to a different reachable master URL.

Options:
  --host=URL              Override Foxwarm master base URL (default: derived from request URL)
  --pairing=TOKEN         Pairing token for first-time setup
  --auth-token=TOKEN      Per-node auth token from /node token (use with --node-id)
  --node-id=ID            Node name (default: node-<hostname>)
  --state-dir=DIR         Persistent data dir (default: ./data)
  --source-dir=DIR        Source dir for node client (default: ./foxwarm-node)
  --auto-approve=REGEX    Auto-approve tools matching regex (e.g. "read|browser_tabs")
  --timeout=SECONDS       Auto-reject after N seconds of no input
  --help                  Show this help

Examples:
  # Full interactive (confirm everything):
  curl ... | bash -s -- --pairing=TOKEN --node-id=macbook

  # Auto-approve read-only tools:
  curl ... | bash -s -- --pairing=TOKEN --node-id=macbook \
    --auto-approve="read|browser_tabs|browser_read"

  # Auto-reject after 60s of no input:
  curl ... | bash -s -- --pairing=TOKEN --node-id=macbook --timeout=60
EOF
}

for arg in "$@"; do
  case "$arg" in
    --host=*) HOST="${arg#*=}" ;;
    --pairing=*) PAIRING="${arg#*=}" ;;
    --auth-token=*) AUTH_TOKEN="${arg#*=}" ;;
    --node-id=*) NODE_ID="${arg#*=}" ;;
    --state-dir=*) STATE_DIR="${arg#*=}" ;;
    --source-dir=*) SOURCE_DIR="${arg#*=}" ;;
    --auto-approve=*) AUTO_APPROVE="${arg#*=}" ;;
    --timeout=*) TIMEOUT="${arg#*=}" ;;
    --help|-h) usage; exit 0 ;;
    *) echo "Unknown argument: $arg" >&2; usage >&2; exit 1 ;;
  esac
done

if [ -n "$PAIRING" ] && [ -n "$AUTH_TOKEN" ]; then
  echo "Error: use either --pairing or --auth-token, not both" >&2
  exit 1
fi

if [ -z "$HOST" ]; then
  echo "Error: --host is required" >&2
  usage >&2
  exit 1
fi

for cmd in curl tar uname; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "Error: $cmd is required" >&2
    exit 1
  fi
done

HOST="${HOST%/}"
CREDENTIALS_FILE="$STATE_DIR/state/node_credentials.json"

mkdir -p "$STATE_DIR/state" "$STATE_DIR/agents" "$STATE_DIR/logs" "$SOURCE_DIR"

if [ -z "$PAIRING" ] && [ -z "$AUTH_TOKEN" ] && [ ! -s "$CREDENTIALS_FILE" ]; then
  echo "Error: --pairing or --auth-token is required for first-time setup (no stored credentials at $CREDENTIALS_FILE)" >&2
  exit 1
fi

# ─── Download & build ───
ABS_STATE_DIR="$(cd "$STATE_DIR" && pwd)"
ABS_SOURCE_DIR="$(cd "$SOURCE_DIR" && pwd)"

# A native client is reused when the channel's SHA-256 sidecar names the archive it was extracted
# from, as computed from that archive after its download. Without a readable sidecar or a SHA-256
# tool the archive is downloaded.
native_sum() {
  if command -v sha256sum >/dev/null 2>&1; then
    native_out="$(sha256sum "$1")" || return 1
  elif command -v shasum >/dev/null 2>&1; then
    native_out="$(shasum -a 256 "$1")" || return 1
  else
    return 1
  fi
  printf '%s\n' "${native_out%% *}"
}
native_published() {
  command -v sha256sum >/dev/null 2>&1 || command -v shasum >/dev/null 2>&1 || return 0
  native_out="$(curl -fsSL "$1.sha256" 2>/dev/null)" || return 0
  native_out="${native_out%% *}"
  case "$native_out" in
    *[!0-9a-f]*) return 0 ;;
  esac
  if [ "${#native_out}" -eq 64 ]; then
    printf '%s\n' "$native_out"
  fi
}
native_installed() { [ -n "$1" ] && [ -x "$2" ] && [ -f "$3" ] && [ "$(cat "$3")" = "$1" ]; }
native_record() {
  if native_out="$(native_sum "$1")" && [ -n "$native_out" ]; then
    printf '%s\n' "$native_out" > "$2"
  else
    rm -f "$2"
  fi
}

NODE_BIN=""
if [ "$(uname -s)/$(uname -m)" = "Darwin/arm64" ]; then
  native_sha="$(native_published "__FOXWARM_NATIVE_CLI_OSX_URL__")"
  if native_installed "$native_sha" "$ABS_SOURCE_DIR/native-cli-node-osx-arm64/Foxwarm.CliNode" "$ABS_SOURCE_DIR/native-cli-node.sha256"; then
    echo "Native macOS arm64 node client is up to date."
    NODE_BIN="$ABS_SOURCE_DIR/native-cli-node-osx-arm64/Foxwarm.CliNode"
  else
    echo "Downloading native macOS arm64 node client ..."
    rm -f "$ABS_SOURCE_DIR/native-cli-node.sha256"
    native_status="$(curl -sSL -w '%{http_code}' "__FOXWARM_NATIVE_CLI_OSX_URL__" -o "$ABS_SOURCE_DIR/native-cli-node.tar.gz")"
    case "$native_status" in
      200)
        tar -xzf "$ABS_SOURCE_DIR/native-cli-node.tar.gz" -C "$ABS_SOURCE_DIR"
        NODE_BIN="$ABS_SOURCE_DIR/native-cli-node-osx-arm64/Foxwarm.CliNode"
        if [ ! -x "$NODE_BIN" ]; then
          echo "Error: downloaded native node executable is missing: $NODE_BIN" >&2
          exit 1
        fi
        native_record "$ABS_SOURCE_DIR/native-cli-node.tar.gz" "$ABS_SOURCE_DIR/native-cli-node.sha256"
        ;;
      404) echo "No native package is published; using the JavaScript node client." ;;
      *) echo "Error: native package download returned HTTP $native_status" >&2; exit 1 ;;
    esac
    rm "$ABS_SOURCE_DIR/native-cli-node.tar.gz"
  fi
fi
if [ "$(uname -s)/$(uname -m)" = "Linux/x86_64" ]; then
  NODE_BIN="$ABS_SOURCE_DIR/native-cli-node-linux-x64/Foxwarm.CliNode"
  native_sha="$(native_published "__FOXWARM_NATIVE_CLI_URL__")"
  if native_installed "$native_sha" "$NODE_BIN" "$ABS_SOURCE_DIR/native-cli-node.sha256"; then
    echo "Native Linux x64 node client is up to date."
  else
    echo "Downloading native Linux x64 node client ..."
    rm -f "$ABS_SOURCE_DIR/native-cli-node.sha256"
    curl -fsSL "__FOXWARM_NATIVE_CLI_URL__" -o "$ABS_SOURCE_DIR/native-cli-node.tar.gz"
    tar -xzf "$ABS_SOURCE_DIR/native-cli-node.tar.gz" -C "$ABS_SOURCE_DIR"
    native_record "$ABS_SOURCE_DIR/native-cli-node.tar.gz" "$ABS_SOURCE_DIR/native-cli-node.sha256"
    rm "$ABS_SOURCE_DIR/native-cli-node.tar.gz"
    if [ ! -x "$NODE_BIN" ]; then
      echo "Error: downloaded native node executable is missing: $NODE_BIN" >&2
      exit 1
    fi
  fi
fi
if [ -n "$NODE_BIN" ]; then
  set -- "$NODE_BIN" --interactive --host "$HOST" --id "$NODE_ID"
else
  if ! command -v node >/dev/null 2>&1; then
    echo "Error: Node.js is required on platforms without a native package" >&2
    exit 1
  fi
  echo "Downloading node source from $HOST/node/source.tar.gz ..."
  curl -fsSL "$HOST/node/source.tar.gz" | tar -xzf - -C "$ABS_SOURCE_DIR"

  NODE_TUI_ENTRYPOINT="$ABS_SOURCE_DIR/packages/cli-node/dist/tui.bundle.js"
  if [ -f "$NODE_TUI_ENTRYPOINT" ]; then
    echo "Using bundled interactive node client from source archive; skipping npm install."
  else
    if ! command -v npm >/dev/null 2>&1; then
      echo "Error: npm is required only when the downloaded bundle is missing and a source build fallback is needed" >&2
      exit 1
    fi
    echo "Bundled interactive node client not found; installing minimal package dependencies and building fallback ..."
    (cd "$ABS_SOURCE_DIR/packages/shared" && npm ci && npm run build)
    (cd "$ABS_SOURCE_DIR/packages/cli-node" && npm ci && npm run build)
    NODE_TUI_ENTRYPOINT="$ABS_SOURCE_DIR/packages/cli-node/dist/tui.bundle.js"
  fi

  # ─── Verify build ───
  if [ ! -f "$NODE_TUI_ENTRYPOINT" ]; then
    NODE_TUI_ENTRYPOINT="$ABS_SOURCE_DIR/packages/cli-node/dist/tui.js"
  fi
  if [ ! -f "$NODE_TUI_ENTRYPOINT" ]; then
    echo "Error: cli-node TUI not found after build" >&2
    exit 1
  fi

  set -- node "$NODE_TUI_ENTRYPOINT" --host "$HOST" --id "$NODE_ID"
fi

if [ -n "$PAIRING" ]; then
  set -- "$@" --token "$PAIRING"
fi

if [ -n "$AUTH_TOKEN" ]; then
  set -- "$@" --auth-token "$AUTH_TOKEN"
fi

set -- "$@" --credentials-file "$ABS_STATE_DIR/state/node_credentials.json"

if [ -n "$AUTO_APPROVE" ]; then
  set -- "$@" --auto-approve "$AUTO_APPROVE"
fi

if [ -n "$TIMEOUT" ]; then
  set -- "$@" --timeout "$TIMEOUT"
fi

echo ""
echo "Starting interactive node client ..."
echo "  Source:      $ABS_SOURCE_DIR"
echo "  State:       $ABS_STATE_DIR"
echo "  Credentials: $ABS_STATE_DIR/state/node_credentials.json"
echo ""

if [ -n "$AUTH_TOKEN" ]; then
  echo "Using per-node auth token."
elif [ -z "$PAIRING" ] || [ -s "$ABS_STATE_DIR/state/node_credentials.json" ]; then
  echo "Using stored credentials."
else
  echo "First run — after startup, approve on master:"
  echo "  /node"
  echo "  /node approve <pending-id> --node-id $NODE_ID"
fi

echo ""

export FOXWARM_NODE_LAUNCH_METHOD=interactive
export FOXWARM_NODE_LAUNCH_DIR="$(pwd -P)"
export FOXWARM_NODE_LAUNCH_STATE_DIR="$ABS_STATE_DIR"
export FOXWARM_NODE_LAUNCH_SOURCE_DIR="$ABS_SOURCE_DIR"

# Run interactively (foreground, stdin attached)
# curl | bash consumes stdin for the script; attach the controlling terminal
# before entering the interactive client.
if [ -n "${NODE_BIN:-}" ]; then
  exec "$@" </dev/tty
fi
exec "$@"
