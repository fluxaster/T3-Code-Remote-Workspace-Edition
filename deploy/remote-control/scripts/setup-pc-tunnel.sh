#!/usr/bin/env bash
set -euo pipefail

# T3 Code Remote Control STCP client helper for macOS / Linux PCs.

ACTION="${1:-status}"
shift || true

SERVER_ADDR=""
SERVER_PORT="7000"
FRPS_TOKEN=""
STCP_SECRET=""
PROXY_NAME="t3-remote-control-pc"
LOCAL_PORT="3773"
INSTALL_DIR="${HOME}/.t3-remote-control"
FRPC_BIN="$(command -v frpc || true)"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --server-addr) SERVER_ADDR="$2"; shift 2 ;;
    --server-port) SERVER_PORT="$2"; shift 2 ;;
    --frps-token) FRPS_TOKEN="$2"; shift 2 ;;
    --stcp-secret) STCP_SECRET="$2"; shift 2 ;;
    --proxy-name) PROXY_NAME="$2"; shift 2 ;;
    --local-port) LOCAL_PORT="$2"; shift 2 ;;
    --frpc-bin) FRPC_BIN="$2"; shift 2 ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

validate_port() {
  local name="$1"
  local value="$2"
  if [[ ! "$value" =~ ^[0-9]+$ ]] || (( value < 1 || value > 65535 )); then
    echo "Invalid ${name}: ${value} (expected 1-65535)" >&2
    exit 1
  fi
}

validate_no_control_chars() {
  local name="$1"
  local value="$2"
  if [[ "$value" == *$'\n'* || "$value" == *$'\r'* || "$value" == *$'\t'* ]]; then
    echo "Invalid ${name}: must not contain newlines or control characters." >&2
    exit 1
  fi
}

toml_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  printf '%s' "$s"
}

CONFIG_FILE="${INSTALL_DIR}/frpc.toml"
LOG_FILE="${INSTALL_DIR}/frpc.log"
PID_FILE="${INSTALL_DIR}/frpc.pid"
LSTART_FILE="${INSTALL_DIR}/frpc.lstart"

is_owned_pid() {
  local pid="$1"
  [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  local args lstart saved_lstart
  args="$(ps -p "$pid" -o args= 2>/dev/null || true)"
  [[ "$args" == *"$CONFIG_FILE"* ]] || return 1
  if [[ -r "$LSTART_FILE" ]]; then
    saved_lstart="$(cat "$LSTART_FILE" || true)"
    lstart="$(ps -p "$pid" -o lstart= 2>/dev/null | sed 's/^ *//; s/ *$//' || true)"
    [[ -n "$saved_lstart" && "$lstart" == "$saved_lstart" ]] || return 1
  fi
  return 0
}

stop_tunnel() {
  if [[ -f "$PID_FILE" ]]; then
    local pid
    pid="$(cat "$PID_FILE" || true)"
    if [[ -n "$pid" ]] && is_owned_pid "$pid"; then
      kill "$pid" || true
      echo "Stopped owned frpc PID $pid"
    fi
    rm -f "$PID_FILE" "$LSTART_FILE"
  fi
}

start_tunnel() {
  if [[ ! -x "$FRPC_BIN" ]]; then
    echo "frpc not found in PATH. Pass --frpc-bin /path/to/frpc." >&2
    exit 1
  fi
  if [[ ! -f "$CONFIG_FILE" ]]; then
    echo "Config not found at $CONFIG_FILE. Run install first." >&2
    exit 1
  fi
  "$FRPC_BIN" verify -c "$CONFIG_FILE"
  stop_tunnel
  nohup "$FRPC_BIN" -c "$CONFIG_FILE" >/dev/null 2>&1 &
  local pid=$!
  sleep 2
  if ! kill -0 "$pid" 2>/dev/null; then
    echo "frpc exited immediately after launch (PID $pid)." >&2
    tail -n 15 "$LOG_FILE" 2>/dev/null || true
    exit 1
  fi
  local lstart
  lstart="$(ps -p "$pid" -o lstart= 2>/dev/null | sed 's/^ *//; s/ *$//' || true)"
  echo "$pid" > "$PID_FILE"
  echo "$lstart" > "$LSTART_FILE"
  echo "Started frpc PID $pid"
  tail -n 8 "$LOG_FILE" 2>/dev/null || true
}

case "$ACTION" in
  install)
    if [[ -z "$SERVER_ADDR" || -z "$FRPS_TOKEN" || -z "$STCP_SECRET" ]]; then
      echo "install requires --server-addr, --frps-token, and --stcp-secret." >&2
      exit 1
    fi
    validate_port "--server-port" "$SERVER_PORT"
    validate_port "--local-port" "$LOCAL_PORT"
    validate_no_control_chars "--server-addr" "$SERVER_ADDR"
    validate_no_control_chars "--frps-token" "$FRPS_TOKEN"
    validate_no_control_chars "--stcp-secret" "$STCP_SECRET"
    if [[ "$SERVER_ADDR" =~ [[:space:]] ]]; then
      echo "Invalid --server-addr: must not contain whitespace." >&2
      exit 1
    fi
    if [[ ! "$PROXY_NAME" =~ ^[A-Za-z0-9._-]+$ ]]; then
      echo "Invalid --proxy-name: allowed A-Z a-z 0-9 . _ -" >&2
      exit 1
    fi
    if [[ ! -x "$FRPC_BIN" ]]; then
      echo "frpc not found in PATH. Pass --frpc-bin /path/to/frpc." >&2
      exit 1
    fi

    mkdir -p "$INSTALL_DIR"
    chmod 700 "$INSTALL_DIR"

    TMP_CONFIG="${CONFIG_FILE}.new"
    umask 077
    cat > "$TMP_CONFIG" <<EOF
serverAddr = "$(toml_escape "$SERVER_ADDR")"
serverPort = ${SERVER_PORT}
auth.method = "token"
auth.token = "$(toml_escape "$FRPS_TOKEN")"
loginFailExit = false
transport.poolCount = 2
transport.heartbeatInterval = 30
transport.heartbeatTimeout = 90
log.to = "$(toml_escape "$LOG_FILE")"
log.level = "info"
log.maxDays = 7

[[proxies]]
name = "$(toml_escape "$PROXY_NAME")"
type = "stcp"
secretKey = "$(toml_escape "$STCP_SECRET")"
localIP = "127.0.0.1"
localPort = ${LOCAL_PORT}
transport.useEncryption = true
transport.useCompression = true
EOF
    chmod 600 "$TMP_CONFIG"
    umask 022

    if ! "$FRPC_BIN" verify -c "$TMP_CONFIG"; then
      rm -f "$TMP_CONFIG"
      echo "frpc config verification failed; existing tunnel left untouched." >&2
      exit 1
    fi
    mv -f "$TMP_CONFIG" "$CONFIG_FILE"
    start_tunnel
    ;;
  start) start_tunnel ;;
  stop) stop_tunnel ;;
  status)
    if [[ -f "$PID_FILE" ]] && is_owned_pid "$(cat "$PID_FILE" || true)"; then
      echo "RUNNING PID=$(cat "$PID_FILE")"
    else
      echo "STOPPED"
    fi
    tail -n 10 "$LOG_FILE" 2>/dev/null || true
    ;;
  *)
    echo "Usage: $0 {install|start|stop|status} [options]" >&2
    exit 1
    ;;
esac
