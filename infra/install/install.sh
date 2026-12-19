#!/bin/sh
# Amalgative Server installer & upgrader for Linux and macOS (Apache-2.0).
# Downloads the official standalone release ZIP from GitHub Releases, verifies its
# SHA-256 checksum against SHA256SUMS.txt, preserves any existing server.env and
# data/ on upgrade, and installs a convenience wrapper at ~/.local/bin/amalgative-server.
#
# Usage:
#   curl -fsSL https://amalgative.com/install-server.sh | sh
#   sh install.sh [--version v0.2.9] [--dir PATH] [--service]
set -eu

REPO="amalgative/Server"
INSTALL_DIR="${AMED_INSTALL_DIR:-${HOME}/.local/share/amalgative-server}"
BIN_DIR="${HOME}/.local/bin"
TAG=""
FROM_DIR=""
WITH_SERVICE=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --version)
      shift
      TAG="${1:-}"
      [ -n "$TAG" ] || { echo "Error: --version requires a value (e.g. v0.2.10)" >&2; exit 2; }
      ;;
    --dir)
      shift
      INSTALL_DIR="${1:-}"
      [ -n "$INSTALL_DIR" ] || { echo "Error: --dir requires a path" >&2; exit 2; }
      ;;
    --from-dir)
      shift
      FROM_DIR="${1:-}"
      [ -n "$FROM_DIR" ] || { echo "Error: --from-dir requires a path" >&2; exit 2; }
      ;;
    --service)
      WITH_SERVICE=1
      ;;
    -h|--help)
      cat <<'EOF'
Install or upgrade Amalgative Server (Linux / macOS).

Options:
  --version TAG     Install a specific tag (default: latest release)
  --dir PATH        Install directory (default: $HOME/.local/share/amalgative-server)
  --from-dir PATH   Install from a local release directory containing ZIP + SHA256SUMS.txt
  --service         Install and start a user background service (systemd/launchd)
  -h, --help        Show this help
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
  esac
  shift
done

OS_RAW=$(uname -s)
ARCH_RAW=$(uname -m)

case "$OS_RAW" in
  Linux)  OS="linux" ;;
  Darwin) OS="macos" ;;
  *) echo "Unsupported OS: $OS_RAW (use Windows installer install-server.ps1 on Windows)" >&2; exit 1 ;;
esac

case "$ARCH_RAW" in
  x86_64|amd64) ARCH="x64" ;;
  arm64|aarch64) ARCH="arm64" ;;
  *) echo "Unsupported CPU architecture: $ARCH_RAW" >&2; exit 1 ;;
esac

TARGET="${OS}-${ARCH}"

need_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Error: required tool '$1' was not found on PATH." >&2
    exit 1
  fi
}

need_cmd unzip
if command -v curl >/dev/null 2>&1; then
  FETCH="curl"
elif command -v wget >/dev/null 2>&1; then
  FETCH="wget"
else
  echo "Error: curl or wget is required." >&2
  exit 1
fi

http_get() {
  if [ "$FETCH" = "curl" ]; then
    curl -fsSL "$1"
  else
    wget -qO- "$1"
  fi
}

http_download() {
  if [ "$FETCH" = "curl" ]; then
    curl -fsSL -o "$2" "$1"
  else
    wget -qO "$2" "$1"
  fi
}

if [ -n "$FROM_DIR" ]; then
  [ -d "$FROM_DIR" ] || { echo "Error: --from-dir does not exist: ${FROM_DIR}" >&2; exit 1; }
  [ -f "${FROM_DIR}/SHA256SUMS.txt" ] || { echo "Error: ${FROM_DIR}/SHA256SUMS.txt not found." >&2; exit 1; }
  if [ -z "$TAG" ]; then
    LOCAL_ZIP=$(find "$FROM_DIR" -maxdepth 1 -type f -name "amalgative-server-*-${TARGET}.zip" | sort | tail -n 1)
    [ -n "$LOCAL_ZIP" ] || { echo "Error: no amalgative-server-*-${TARGET}.zip found in ${FROM_DIR}" >&2; exit 1; }
    BASE_ZIP=$(basename "$LOCAL_ZIP")
    VER="${BASE_ZIP#amalgative-server-}"
    VER="${VER%-${TARGET}.zip}"
    TAG="v${VER}"
  fi
elif [ -z "$TAG" ]; then
  echo "Checking latest Amalgative Server release..."
  RELEASE_JSON=$(http_get "https://api.github.com/repos/${REPO}/releases/latest")
  TAG=$(printf '%s' "$RELEASE_JSON" | tr ',' '\n' | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)
  if [ -z "$TAG" ]; then
    echo "Error: could not resolve latest release tag from GitHub API." >&2
    exit 1
  fi
fi

VER="${TAG#v}"
ZIP_NAME="amalgative-server-${VER}-${TARGET}.zip"
BASE_URL="https://github.com/${REPO}/releases/download/${TAG}"

TMP_DIR=$(mktemp -d 2>/dev/null || mktemp -d -t amed-install)
cleanup() { rm -rf "$TMP_DIR"; }
trap cleanup EXIT INT TERM

if [ -n "$FROM_DIR" ]; then
  echo "Installing ${ZIP_NAME} (${TAG}) from ${FROM_DIR}..."
  [ -f "${FROM_DIR}/${ZIP_NAME}" ] || { echo "Error: ${FROM_DIR}/${ZIP_NAME} not found." >&2; exit 1; }
  cp "${FROM_DIR}/${ZIP_NAME}" "${TMP_DIR}/${ZIP_NAME}"
  cp "${FROM_DIR}/SHA256SUMS.txt" "${TMP_DIR}/SHA256SUMS.txt"
else
  echo "Downloading ${ZIP_NAME} (${TAG})..."
  http_download "${BASE_URL}/${ZIP_NAME}" "${TMP_DIR}/${ZIP_NAME}"
  http_download "${BASE_URL}/SHA256SUMS.txt" "${TMP_DIR}/SHA256SUMS.txt"
fi

EXPECTED_SHA=$(awk -v f="$ZIP_NAME" '$2 == f || $2 == ("*" f) { print $1; exit }' "${TMP_DIR}/SHA256SUMS.txt")
if [ -z "$EXPECTED_SHA" ]; then
  echo "Error: ${ZIP_NAME} not listed in SHA256SUMS.txt" >&2
  exit 1
fi

if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL_SHA=$(sha256sum "${TMP_DIR}/${ZIP_NAME}" | awk '{print $1}')
elif command -v shasum >/dev/null 2>&1; then
  ACTUAL_SHA=$(shasum -a 256 "${TMP_DIR}/${ZIP_NAME}" | awk '{print $1}')
elif command -v openssl >/dev/null 2>&1; then
  ACTUAL_SHA=$(openssl dgst -sha256 "${TMP_DIR}/${ZIP_NAME}" | awk '{print $NF}')
else
  echo "Error: sha256sum, shasum, or openssl is required for checksum verification." >&2
  exit 1
fi

if [ "$EXPECTED_SHA" != "$ACTUAL_SHA" ]; then
  echo "Error: SHA-256 mismatch for ${ZIP_NAME} (expected ${EXPECTED_SHA}, got ${ACTUAL_SHA})" >&2
  exit 1
fi
echo "SHA-256 verified (${ACTUAL_SHA})."

UNPACK="${TMP_DIR}/unpack"
mkdir -p "$UNPACK"
unzip -q "${TMP_DIR}/${ZIP_NAME}" -d "$UNPACK"
SRC_DIR="${UNPACK}/amalgative-server-${VER}-${TARGET}"
[ -d "$SRC_DIR" ] || SRC_DIR=$(find "$UNPACK" -mindepth 1 -maxdepth 1 -type d | head -n 1)

mkdir -p "$INSTALL_DIR"
# Snapshot existing database before overwriting binaries during an upgrade.
if [ -f "${INSTALL_DIR}/data/rooms.db" ] && [ -x "${INSTALL_DIR}/doctor.sh" ]; then
  BACKUP_OUT="${INSTALL_DIR}/data/backups/pre-upgrade-${VER}.sqlite"
  "${INSTALL_DIR}/doctor.sh" backup "$BACKUP_OUT" >/dev/null 2>&1 || true
fi

# Copy runtime files without disturbing server.env or data/
rm -rf "${INSTALL_DIR}/node"
cp -R "${SRC_DIR}/node" "${INSTALL_DIR}/node"
for f in server.mjs doctor.mjs admin.html server.env.example README.txt THIRD_PARTY_NOTICES.txt start.sh doctor.sh; do
  if [ -f "${SRC_DIR}/${f}" ]; then
    cp "${SRC_DIR}/${f}" "${INSTALL_DIR}/${f}"
  fi
done
chmod 755 "${INSTALL_DIR}/start.sh" "${INSTALL_DIR}/doctor.sh" "${INSTALL_DIR}/node/bin/node" 2>/dev/null || true
printf '%s\n' "$VER" > "${INSTALL_DIR}/VERSION"

mkdir -p "$BIN_DIR"
cat > "${BIN_DIR}/amalgative-server" <<EOF
#!/bin/sh
set -eu
DIR="${INSTALL_DIR}"
CMD="\${1:-start}"
check_update() {
  CUR=\$(cat "\$DIR/VERSION" 2>/dev/null || echo "unknown")
  REL_JSON=\$(curl -fsSL "https://api.github.com/repos/amalgative/Server/releases/latest" -H "User-Agent: amalgative-server-cli" 2>/dev/null || true)
  LATEST=\$(printf '%s' "\$REL_JSON" | tr -d '\n' | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
  if [ -z "\$LATEST" ]; then
    echo "Installed: v\${CUR} (unable to reach GitHub Releases)"
    exit 1
  fi
  LATEST_NUM=\${LATEST#v}
  if [ "\$CUR" = "\$LATEST_NUM" ]; then
    echo "Up to date: v\${CUR}"
  else
    echo "Update available: v\${CUR} -> v\${LATEST_NUM} (run: amalgative-server update)"
  fi
}
svc_cmd() {
  SUB="\${1:-status}"
  OS_NAME=\$(uname -s)
  if [ "\$OS_NAME" = "Linux" ] && command -v systemctl >/dev/null 2>&1; then
    UNIT_DIR="\${HOME}/.config/systemd/user"
    UNIT="\${UNIT_DIR}/amalgative-server.service"
    case "\$SUB" in
      install)
        mkdir -p "\$UNIT_DIR"
        cat > "\$UNIT" <<UNIT_EOF
[Unit]
Description=Amalgative Server (Apache-2.0 collaboration server)
After=network.target

[Service]
Type=simple
WorkingDirectory=\$DIR
ExecStart=\$DIR/start.sh
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
UNIT_EOF
        systemctl --user daemon-reload
        systemctl --user enable --now amalgative-server.service
        echo "Installed and started amalgative-server.service"
        ;;
      status)
        if [ ! -f "\$UNIT" ]; then echo "Service not installed (run: amalgative-server service install)"; exit 0; fi
        systemctl --user status --no-pager amalgative-server.service || true
        ;;
      start)
        systemctl --user start amalgative-server.service
        echo "Started amalgative-server.service"
        ;;
      stop)
        systemctl --user stop amalgative-server.service
        echo "Stopped amalgative-server.service"
        ;;
      restart)
        systemctl --user restart amalgative-server.service
        echo "Restarted amalgative-server.service"
        ;;
      logs)
        journalctl --user -u amalgative-server.service -n 80 --no-pager || true
        ;;
      uninstall)
        systemctl --user disable --now amalgative-server.service >/dev/null 2>&1 || true
        rm -f "\$UNIT"
        systemctl --user daemon-reload >/dev/null 2>&1 || true
        echo "Removed amalgative-server.service"
        ;;
      *) echo "Usage: amalgative-server service [install|start|stop|status|restart|logs|uninstall]" >&2; exit 2 ;;
    esac
  elif [ "\$OS_NAME" = "Darwin" ] && command -v launchctl >/dev/null 2>&1; then
    PLIST="\${HOME}/Library/LaunchAgents/com.amalgative.server.plist"
    case "\$SUB" in
      install)
        mkdir -p "\${HOME}/Library/LaunchAgents" "\$DIR/data"
        cat > "\$PLIST" <<PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.amalgative.server</string>
  <key>ProgramArguments</key><array><string>\$DIR/start.sh</string></array>
  <key>WorkingDirectory</key><string>\$DIR</string>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>\$DIR/data/server.log</string>
  <key>StandardErrorPath</key><string>\$DIR/data/server.err.log</string>
</dict></plist>
PLIST_EOF
        launchctl bootout "gui/\$(id -u)/com.amalgative.server" >/dev/null 2>&1 || launchctl unload "\$PLIST" >/dev/null 2>&1 || true
        launchctl bootstrap "gui/\$(id -u)" "\$PLIST" >/dev/null 2>&1 || launchctl load -w "\$PLIST"
        echo "Installed and loaded com.amalgative.server"
        ;;
      status)
        if [ ! -f "\$PLIST" ]; then echo "Service not installed (run: amalgative-server service install)"; exit 0; fi
        launchctl list com.amalgative.server || echo "Service inactive"
        ;;
      start)
        launchctl bootstrap "gui/\$(id -u)" "\$PLIST" >/dev/null 2>&1 || launchctl load -w "\$PLIST"
        echo "Started com.amalgative.server"
        ;;
      stop)
        launchctl bootout "gui/\$(id -u)/com.amalgative.server" >/dev/null 2>&1 || launchctl unload "\$PLIST" >/dev/null 2>&1 || true
        echo "Stopped com.amalgative.server"
        ;;
      restart)
        launchctl kickstart -k "gui/\$(id -u)/com.amalgative.server"
        echo "Restarted com.amalgative.server"
        ;;
      logs)
        tail -n 80 "\$DIR/data/server.log" "\$DIR/data/server.err.log" 2>/dev/null || echo "No logs yet."
        ;;
      uninstall)
        launchctl bootout "gui/\$(id -u)/com.amalgative.server" >/dev/null 2>&1 || launchctl unload "\$PLIST" >/dev/null 2>&1 || true
        rm -f "\$PLIST"
        echo "Removed com.amalgative.server"
        ;;
      *) echo "Usage: amalgative-server service [install|start|stop|status|restart|logs|uninstall]" >&2; exit 2 ;;
    esac
  else
    echo "Service manager unavailable on this host (systemd user or launchd required)."
    exit 0
  fi
}
case "\$CMD" in
  start)
    shift || true
    exec "\$DIR/start.sh" "\$@"
    ;;
  doctor)
    shift
    exec "\$DIR/doctor.sh" "\$@"
    ;;
  service)
    shift || true
    svc_cmd "\${1:-status}"
    ;;
  update|upgrade)
    shift || true
    if [ "\${1:-}" = "--check" ]; then
      check_update
      exit 0
    fi
    exec sh -c 'curl -fsSL https://amalgative.com/install-server.sh | sh -s -- --dir "'"\$DIR"'" "\$@"' _ "\$@"
    ;;
  version)
    cat "\$DIR/VERSION" 2>/dev/null || echo "unknown"
    ;;
  *)
    exec "\$DIR/start.sh" "\$@"
    ;;
esac
EOF
chmod 755 "${BIN_DIR}/amalgative-server"

if [ "$WITH_SERVICE" -eq 0 ]; then
  if [ "$OS" = "linux" ] && command -v systemctl >/dev/null 2>&1 && systemctl --user is-active --quiet amalgative-server.service 2>/dev/null; then
    systemctl --user restart amalgative-server.service
    echo "Restarted active systemd user service: amalgative-server.service"
  elif [ "$OS" = "macos" ] && command -v launchctl >/dev/null 2>&1 && launchctl list com.amalgative.server >/dev/null 2>&1; then
    launchctl kickstart -k "gui/$(id -u)/com.amalgative.server" >/dev/null 2>&1 || true
    echo "Restarted launchd user agent: com.amalgative.server"
  fi
fi

if [ "$WITH_SERVICE" -eq 1 ]; then
  if [ "$OS" = "linux" ] && command -v systemctl >/dev/null 2>&1; then
    UNIT_DIR="${HOME}/.config/systemd/user"
    mkdir -p "$UNIT_DIR"
    cat > "${UNIT_DIR}/amalgative-server.service" <<EOF
[Unit]
Description=Amalgative Server (Apache-2.0 collaboration server)
After=network.target

[Service]
Type=simple
WorkingDirectory=${INSTALL_DIR}
ExecStart=${INSTALL_DIR}/start.sh
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
EOF
    systemctl --user daemon-reload
    systemctl --user enable --now amalgative-server.service
    echo "Enabled systemd user service: amalgative-server.service"
  elif [ "$OS" = "macos" ] && command -v launchctl >/dev/null 2>&1; then
    PLIST_DIR="${HOME}/Library/LaunchAgents"
    mkdir -p "$PLIST_DIR" "${INSTALL_DIR}/data"
    cat > "${PLIST_DIR}/com.amalgative.server.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.amalgative.server</string>
  <key>ProgramArguments</key>
  <array><string>${INSTALL_DIR}/start.sh</string></array>
  <key>WorkingDirectory</key><string>${INSTALL_DIR}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${INSTALL_DIR}/data/server.log</string>
  <key>StandardErrorPath</key><string>${INSTALL_DIR}/data/server.err.log</string>
</dict>
</plist>
EOF
    launchctl unload "${PLIST_DIR}/com.amalgative.server.plist" >/dev/null 2>&1 || true
    launchctl load -w "${PLIST_DIR}/com.amalgative.server.plist"
    echo "Loaded launchd user agent: com.amalgative.server"
  else
    echo "Warning: --service skipped (systemd user or launchd unavailable)." >&2
  fi
fi

echo ""
echo "Installed Amalgative Server ${TAG} (${TARGET}) to:"
echo "  ${INSTALL_DIR}"
echo ""
echo "Run it with:"
echo "  ${INSTALL_DIR}/start.sh"
echo "Or via PATH wrapper (~/.local/bin):"
echo "  amalgative-server start"
echo "  amalgative-server doctor check"
echo "  amalgative-server update"
