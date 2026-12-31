#!/usr/bin/env bash
set -euo pipefail

# T3 Code Self-Hosted Remote Control Relay Setup (Linux VPS)
# Sets up an STCP loopback frpc visitor + HAProxy TLS/WSS edge forwarding to your PC T3 Desktop.
# Works with both Let's Encrypt IP certificates (no domain required) and standard domain certificates.

usage() {
  cat <<'EOF'
Usage:
  sudo bash setup-relay-linux.sh \
    --public-port 52010 \
    --tls-pem /path/to/combined-fullchain-and-privkey.pem \
    --frps-token <FRPS_AUTH_TOKEN> \
    --stcp-secret <STCP_SECRET_KEY> \
    [--frpc-bin /usr/local/bin/frpc] \
    [--frps-port 7000] \
    [--visitor-port 18799] \
    [--proxy-name t3-remote-control-pc] \
    [--certbot-lineage-match <ip-or-domain-lineage-name>]

Notes:
  - --tls-pem must be a combined PEM file (fullchain.pem + privkey.pem) readable by root.
    All binaries, configs, and certificates are validated before swapping; if service restart fails,
    the previous working files and services are restored automatically.
  - Pass --certbot-lineage-match (e.g. 203.0.113.10 or t3.example.com) so Certbot renewals
    automatically rebuild, validate, and atomically swap /opt/t3-remote-control/public.pem with rollback on failure.
  - Ensure your cloud firewall opens --public-port (TCP) and --frps-port (TCP).
EOF
}

validate_port() {
  local name="$1"
  local value="$2"
  if [[ ! "$value" =~ ^[0-9]+$ ]] || (( value < 1 || value > 65535 )); then
    echo "Invalid port for ${name}: ${value} (expected integer 1-65535)" >&2
    exit 1
  fi
}

validate_safe_name() {
  local name="$1"
  local value="$2"
  if [[ ! "$value" =~ ^[A-Za-z0-9._-]+$ ]]; then
    echo "Invalid ${name}: ${value} (allowed: A-Z a-z 0-9 . _ -)" >&2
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

validate_combined_pem() {
  local pem_path="$1"
  if ! openssl x509 -in "$pem_path" -checkend 0 -noout >/dev/null 2>&1; then
    echo "Certificate in ${pem_path} is invalid or already expired." >&2
    return 1
  fi
  local cert_pub key_pub
  cert_pub="$(openssl x509 -in "$pem_path" -pubkey -noout)"
  key_pub="$(openssl pkey -in "$pem_path" -pubout)"
  if [[ -z "$cert_pub" || "$cert_pub" != "$key_pub" ]]; then
    echo "Certificate and private key in ${pem_path} do not match." >&2
    return 1
  fi
}

PUBLIC_PORT="52010"
TLS_PEM=""
FRPS_TOKEN=""
STCP_SECRET=""
FRPC_BIN="$(command -v frpc || true)"
FRPS_PORT="7000"
VISITOR_PORT="18799"
PROXY_NAME="t3-remote-control-pc"
CERTBOT_LINEAGE_MATCH=""
INSTALL_DIR="/opt/t3-remote-control"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --public-port) PUBLIC_PORT="$2"; shift 2 ;;
    --tls-pem) TLS_PEM="$2"; shift 2 ;;
    --frps-token) FRPS_TOKEN="$2"; shift 2 ;;
    --stcp-secret) STCP_SECRET="$2"; shift 2 ;;
    --frpc-bin) FRPC_BIN="$2"; shift 2 ;;
    --frps-port) FRPS_PORT="$2"; shift 2 ;;
    --visitor-port) VISITOR_PORT="$2"; shift 2 ;;
    --proxy-name) PROXY_NAME="$2"; shift 2 ;;
    --certbot-lineage-match) CERTBOT_LINEAGE_MATCH="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; usage; exit 1 ;;
  esac
done

if [[ $EUID -ne 0 ]]; then
  echo "Please run as root (sudo)." >&2
  exit 1
fi

for required in TLS_PEM FRPS_TOKEN STCP_SECRET FRPC_BIN; do
  if [[ -z "${!required}" ]]; then
    echo "Missing required option: $required" >&2
    usage
    exit 1
  fi
done

validate_port "--public-port" "$PUBLIC_PORT"
validate_port "--frps-port" "$FRPS_PORT"
validate_port "--visitor-port" "$VISITOR_PORT"
validate_safe_name "--proxy-name" "$PROXY_NAME"
validate_no_control_chars "--frps-token" "$FRPS_TOKEN"
validate_no_control_chars "--stcp-secret" "$STCP_SECRET"
if [[ -n "$CERTBOT_LINEAGE_MATCH" ]]; then
  validate_safe_name "--certbot-lineage-match" "$CERTBOT_LINEAGE_MATCH"
fi

if [[ ! -x "$FRPC_BIN" ]]; then
  echo "frpc binary not found or not executable: $FRPC_BIN" >&2
  exit 1
fi

if [[ ! -r "$TLS_PEM" ]]; then
  echo "TLS PEM file not found or not readable: $TLS_PEM" >&2
  exit 1
fi

if ! command -v haproxy >/dev/null 2>&1; then
  echo "haproxy is not installed. Install it first (e.g. apt-get install -y haproxy)." >&2
  exit 1
fi

if ! command -v openssl >/dev/null 2>&1; then
  echo "openssl is required to verify TLS certificates. Install openssl first." >&2
  exit 1
fi

HAPROXY_BIN="$(command -v haproxy)"
FIXED_PEM="${INSTALL_DIR}/public.pem"
FRPC_UNIT="/etc/systemd/system/t3-remote-control-frpc.service"
HAPROXY_UNIT="/etc/systemd/system/t3-remote-control-haproxy.service"

STAGE_DIR="$(mktemp -d "${INSTALL_DIR}.stage.XXXXXX" 2>/dev/null || mktemp -d "/tmp/t3-remote-control.stage.XXXXXX")"
chmod 700 "$STAGE_DIR"
BACKUP_DIR="$(mktemp -d "/tmp/t3-remote-control.backup.XXXXXX")"
chmod 700 "$BACKUP_DIR"
KEEP_BACKUP_ON_EXIT=0

cleanup_temps() {
  rm -rf "$STAGE_DIR"
  if (( KEEP_BACKUP_ON_EXIT == 0 )); then
    rm -rf "$BACKUP_DIR"
  else
    echo "Backup preserved for manual recovery at: ${BACKUP_DIR}" >&2
  fi
}
trap cleanup_temps EXIT

# 1. Stage and verify ALL candidate artifacts BEFORE touching any live file or service
CANDIDATE_FRPC="${STAGE_DIR}/frpc"
CANDIDATE_TOML="${STAGE_DIR}/frpc.toml"
CANDIDATE_PEM="${STAGE_DIR}/public.pem"
CANDIDATE_HAPROXY_TEST="${STAGE_DIR}/haproxy.test.cfg"
CANDIDATE_HAPROXY_CFG="${STAGE_DIR}/haproxy.cfg"

cp -f "$FRPC_BIN" "$CANDIDATE_FRPC"
chmod 755 "$CANDIDATE_FRPC"

umask 077
cp -f "$TLS_PEM" "$CANDIDATE_PEM"
chmod 600 "$CANDIDATE_PEM"
umask 022
validate_combined_pem "$CANDIDATE_PEM"

ESCAPED_TOKEN="$(toml_escape "$FRPS_TOKEN")"
ESCAPED_SECRET="$(toml_escape "$STCP_SECRET")"
ESCAPED_PROXY="$(toml_escape "$PROXY_NAME")"

umask 077
cat > "$CANDIDATE_TOML" <<EOF
# Relay-side frpc STCP visitor (loopback only)
serverAddr = "127.0.0.1"
serverPort = ${FRPS_PORT}
auth.method = "token"
auth.token = "${ESCAPED_TOKEN}"
loginFailExit = false
log.level = "info"

[[visitors]]
name = "${ESCAPED_PROXY}-visitor"
type = "stcp"
serverName = "${ESCAPED_PROXY}"
secretKey = "${ESCAPED_SECRET}"
bindAddr = "127.0.0.1"
bindPort = ${VISITOR_PORT}
EOF
chmod 600 "$CANDIDATE_TOML"
umask 022
"$CANDIDATE_FRPC" verify -c "$CANDIDATE_TOML"

render_haproxy_cfg() {
  local pem_path="$1"
  cat <<EOF
# Stateless TLS/WSS relay for T3 Code Remote Control
global
    maxconn 512
    ssl-default-bind-options ssl-min-ver TLSv1.2

defaults
    mode http
    option http-keep-alive
    option http-no-delay
    timeout connect 10s
    timeout http-request 120s
    timeout http-keep-alive 60s
    timeout client 2h
    timeout server 2h
    timeout tunnel 24h

backend auth_rate_limits
    stick-table type ip size 20k expire 5m store http_req_rate(60s)

frontend t3_remote_control_https
    bind :${PUBLIC_PORT} ssl crt ${pem_path} alpn http/1.1
    stick-table type ip size 20k expire 2m store http_req_rate(10s),conn_cur
    http-request track-sc0 src
    http-request return status 429 hdr Retry-After 10 content-type text/plain string "Too Many Requests" if { sc_http_req_rate(0) gt 400 }
    http-request return status 429 hdr Retry-After 10 content-type text/plain string "Too Many Requests" if { sc_conn_cur(0) gt 80 }

    acl is_auth_exchange path /api/auth/browser-session /oauth/token
    http-request track-sc1 src table auth_rate_limits if is_auth_exchange
    http-request return status 429 hdr Retry-After 60 content-type text/plain string "Too Many Requests" if is_auth_exchange { sc_http_req_rate(1,auth_rate_limits) gt 20 }

    http-request set-header X-Forwarded-For %[src]
    http-request set-header X-Real-IP %[src]
    http-request set-header X-Forwarded-Proto https
    http-request set-header X-Forwarded-Host %[req.hdr(Host)]

    default_backend t3_remote_control_pc

backend t3_remote_control_pc
    server pc_tunnel 127.0.0.1:${VISITOR_PORT}
EOF
}

render_haproxy_cfg "$CANDIDATE_PEM" > "$CANDIDATE_HAPROXY_TEST"
"$HAPROXY_BIN" -c -f "$CANDIDATE_HAPROXY_TEST"

render_haproxy_cfg "$FIXED_PEM" > "$CANDIDATE_HAPROXY_CFG"
chmod 644 "$CANDIDATE_HAPROXY_CFG"

# 2. Record previous active states and back up ALL existing files before committing
mkdir -p "$INSTALL_DIR"
chmod 700 "$INSTALL_DIR"

prev_frpc_active=0
prev_haproxy_active=0
prev_frpc_enabled=0
prev_haproxy_enabled=0
systemctl is-active --quiet t3-remote-control-frpc.service && prev_frpc_active=1 || true
systemctl is-active --quiet t3-remote-control-haproxy.service && prev_haproxy_active=1 || true
systemctl is-enabled --quiet t3-remote-control-frpc.service 2>/dev/null && prev_frpc_enabled=1 || true
systemctl is-enabled --quiet t3-remote-control-haproxy.service 2>/dev/null && prev_haproxy_enabled=1 || true

backup_file() {
  local src="$1"
  local name="$2"
  if [[ -f "$src" ]]; then
    cp -p "$src" "${BACKUP_DIR}/${name}"
  fi
}

restore_file() {
  local dst="$1"
  local name="$2"
  local backup="${BACKUP_DIR}/${name}"
  local tmp="${dst}.restore.$$"

  if [[ -f "$backup" ]]; then
    if ! cp -p "$backup" "$tmp"; then
      rm -f "$tmp"
      return 1
    fi
    if ! mv -f "$tmp" "$dst"; then
      rm -f "$tmp"
      return 1
    fi
  else
    rm -f "$dst" || return 1
  fi
}

backup_file "${INSTALL_DIR}/frpc" "frpc"
backup_file "${INSTALL_DIR}/frpc.toml" "frpc.toml"
backup_file "$FIXED_PEM" "public.pem"
backup_file "${INSTALL_DIR}/haproxy.cfg" "haproxy.cfg"
backup_file "$FRPC_UNIT" "frpc.service"
backup_file "$HAPROXY_UNIT" "haproxy.service"

rollback_service_state() {
  local svc="$1"
  local was_active="$2"
  local was_enabled="$3"
  local had_unit="$4"
  local failed=0

  if (( was_active == 0 )); then
    local load_state active_state
    load_state="$(systemctl show -p LoadState --value "$svc" 2>/dev/null || true)"
    if [[ "$load_state" != "not-found" ]]; then
      if ! systemctl stop "$svc"; then
        echo "Rollback failed: could not stop ${svc}" >&2
        failed=1
      else
        active_state="$(systemctl show -p ActiveState --value "$svc" 2>/dev/null || true)"
        if [[ "$active_state" != "inactive" && "$active_state" != "failed" ]]; then
          echo "Rollback failed: ${svc} remained in ActiveState=${active_state} after stop" >&2
          failed=1
        fi
      fi
    fi
  fi

  if (( was_enabled == 0 )); then
    if systemctl is-enabled --quiet "$svc" 2>/dev/null; then
      if ! systemctl disable "$svc" >/dev/null 2>&1 || systemctl is-enabled --quiet "$svc" 2>/dev/null; then
        echo "Rollback failed: could not disable ${svc}" >&2
        failed=1
      fi
    fi
  elif (( had_unit == 1 )); then
    # Re-enabled after unit restore below.
    :
  fi

  return "$failed"
}

rollback_install() {
  echo "Commit or service activation failed; rolling back relay files and restoring prior services..." >&2
  local rollback_failed=0
  local had_frpc_unit=0
  local had_haproxy_unit=0
  [[ -f "${BACKUP_DIR}/frpc.service" ]] && had_frpc_unit=1
  [[ -f "${BACKUP_DIR}/haproxy.service" ]] && had_haproxy_unit=1

  # Stop/disable services that were not previously active/enabled while unit files are still loaded
  rollback_service_state "t3-remote-control-haproxy.service" "$prev_haproxy_active" "$prev_haproxy_enabled" "$had_haproxy_unit" || rollback_failed=1
  rollback_service_state "t3-remote-control-frpc.service" "$prev_frpc_active" "$prev_frpc_enabled" "$had_frpc_unit" || rollback_failed=1

  restore_file "${INSTALL_DIR}/frpc" "frpc" || { echo "Rollback failed: restore ${INSTALL_DIR}/frpc" >&2; rollback_failed=1; }
  restore_file "${INSTALL_DIR}/frpc.toml" "frpc.toml" || { echo "Rollback failed: restore ${INSTALL_DIR}/frpc.toml" >&2; rollback_failed=1; }
  restore_file "$FIXED_PEM" "public.pem" || { echo "Rollback failed: restore ${FIXED_PEM}" >&2; rollback_failed=1; }
  restore_file "${INSTALL_DIR}/haproxy.cfg" "haproxy.cfg" || { echo "Rollback failed: restore ${INSTALL_DIR}/haproxy.cfg" >&2; rollback_failed=1; }
  restore_file "$FRPC_UNIT" "frpc.service" || { echo "Rollback failed: restore ${FRPC_UNIT}" >&2; rollback_failed=1; }
  restore_file "$HAPROXY_UNIT" "haproxy.service" || { echo "Rollback failed: restore ${HAPROXY_UNIT}" >&2; rollback_failed=1; }

  systemctl daemon-reload || { echo "Rollback failed: systemctl daemon-reload" >&2; rollback_failed=1; }

  if (( prev_frpc_enabled == 1 && had_frpc_unit == 1 )); then
    if ! systemctl enable t3-remote-control-frpc.service >/dev/null 2>&1 || ! systemctl is-enabled --quiet t3-remote-control-frpc.service 2>/dev/null; then
      echo "Rollback failed: could not re-enable t3-remote-control-frpc.service" >&2
      rollback_failed=1
    fi
  fi
  if (( prev_haproxy_enabled == 1 && had_haproxy_unit == 1 )); then
    if ! systemctl enable t3-remote-control-haproxy.service >/dev/null 2>&1 || ! systemctl is-enabled --quiet t3-remote-control-haproxy.service 2>/dev/null; then
      echo "Rollback failed: could not re-enable t3-remote-control-haproxy.service" >&2
      rollback_failed=1
    fi
  fi

  if (( prev_frpc_active == 1 )); then
    if ! systemctl restart t3-remote-control-frpc.service || ! systemctl is-active --quiet t3-remote-control-frpc.service; then
      echo "Rollback failed: could not restore t3-remote-control-frpc.service" >&2
      rollback_failed=1
    fi
  fi

  if (( prev_haproxy_active == 1 )); then
    if ! systemctl restart t3-remote-control-haproxy.service || ! systemctl is-active --quiet t3-remote-control-haproxy.service; then
      echo "Rollback failed: could not restore t3-remote-control-haproxy.service" >&2
      rollback_failed=1
    fi
  fi

  if (( rollback_failed != 0 )); then
    KEEP_BACKUP_ON_EXIT=1
    echo "Rollback encountered errors; backup kept at ${BACKUP_DIR}." >&2
  fi
}

# 3. Commit staged files and restart services as a single rollback-guarded transaction
commit_and_restart() {
  cp -f "$CANDIDATE_FRPC" "${INSTALL_DIR}/frpc.new" || return 1
  chmod 755 "${INSTALL_DIR}/frpc.new" || return 1
  mv -f "${INSTALL_DIR}/frpc.new" "${INSTALL_DIR}/frpc" || return 1

  umask 077
  cp -f "$CANDIDATE_TOML" "${INSTALL_DIR}/frpc.toml.new" || { umask 022; return 1; }
  chmod 600 "${INSTALL_DIR}/frpc.toml.new" || { umask 022; return 1; }
  mv -f "${INSTALL_DIR}/frpc.toml.new" "${INSTALL_DIR}/frpc.toml" || { umask 022; return 1; }

  cp -f "$CANDIDATE_PEM" "${FIXED_PEM}.new" || { umask 022; return 1; }
  chmod 600 "${FIXED_PEM}.new" || { umask 022; return 1; }
  mv -f "${FIXED_PEM}.new" "$FIXED_PEM" || { umask 022; return 1; }
  umask 022

  cp -f "$CANDIDATE_HAPROXY_CFG" "${INSTALL_DIR}/haproxy.cfg.new" || return 1
  chmod 644 "${INSTALL_DIR}/haproxy.cfg.new" || return 1
  mv -f "${INSTALL_DIR}/haproxy.cfg.new" "${INSTALL_DIR}/haproxy.cfg" || return 1

  cat > "$FRPC_UNIT" <<EOF || return 1
[Unit]
Description=T3 Code Remote Control STCP visitor (127.0.0.1:${VISITOR_PORT})
After=network-online.target frps.service
Wants=network-online.target

[Service]
Type=simple
ExecStart=${INSTALL_DIR}/frpc -c ${INSTALL_DIR}/frpc.toml
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

  cat > "$HAPROXY_UNIT" <<EOF || return 1
[Unit]
Description=T3 Code Remote Control stateless TLS/WSS relay (:${PUBLIC_PORT} -> 127.0.0.1:${VISITOR_PORT})
After=network-online.target t3-remote-control-frpc.service
Wants=network-online.target

[Service]
Type=notify
ExecStartPre=${HAPROXY_BIN} -c -q -f ${INSTALL_DIR}/haproxy.cfg
ExecStart=${HAPROXY_BIN} -Ws -f ${INSTALL_DIR}/haproxy.cfg -p /run/t3-remote-control-haproxy.pid
ExecReload=${HAPROXY_BIN} -c -q -f ${INSTALL_DIR}/haproxy.cfg
ExecReload=/bin/kill -USR2 \$MAINPID
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

  systemctl daemon-reload || return 1
  systemctl enable t3-remote-control-frpc.service t3-remote-control-haproxy.service || return 1

  systemctl restart t3-remote-control-frpc.service || return 1
  systemctl is-active --quiet t3-remote-control-frpc.service || return 1

  systemctl restart t3-remote-control-haproxy.service || return 1
  systemctl is-active --quiet t3-remote-control-haproxy.service || return 1
}

if ! commit_and_restart; then
  rm -f "${INSTALL_DIR}/frpc.new" "${INSTALL_DIR}/frpc.toml.new" "${FIXED_PEM}.new" "${INSTALL_DIR}/haproxy.cfg.new" || true
  rollback_install
  exit 1
fi

# 4. Install Certbot renewal hook only after relay services are confirmed healthy
if [[ -n "$CERTBOT_LINEAGE_MATCH" ]]; then
  umask 077
  printf 'CERTBOT_LINEAGE_MATCH=%s\n' "$CERTBOT_LINEAGE_MATCH" > "${INSTALL_DIR}/certbot-hook.env"
  chmod 600 "${INSTALL_DIR}/certbot-hook.env"
  umask 022

  mkdir -p /etc/letsencrypt/renewal-hooks/deploy
  cat > /etc/letsencrypt/renewal-hooks/deploy/t3-remote-control.sh <<'HOOK'
#!/usr/bin/env bash
set -euo pipefail

ENV_FILE="/opt/t3-remote-control/certbot-hook.env"
TARGET_PEM="/opt/t3-remote-control/public.pem"
HAPROXY_CFG="/opt/t3-remote-control/haproxy.cfg"

[[ -r "$ENV_FILE" ]] || exit 0
# shellcheck source=/dev/null
. "$ENV_FILE"
[[ -n "${CERTBOT_LINEAGE_MATCH:-}" ]] || exit 0

case "${RENEWED_LINEAGE:-}" in
  */"${CERTBOT_LINEAGE_MATCH}") ;;
  *) exit 0 ;;
esac

FULLCHAIN="${RENEWED_LINEAGE}/fullchain.pem"
PRIVKEY="${RENEWED_LINEAGE}/privkey.pem"
[[ -r "$FULLCHAIN" && -r "$PRIVKEY" ]] || { echo "Missing cert/key in ${RENEWED_LINEAGE}" >&2; exit 1; }

command -v openssl >/dev/null 2>&1 || { echo "openssl is required to verify renewed certificate." >&2; exit 1; }

TMP_PEM="${TARGET_PEM}.tmp.$$"
BACKUP_PEM="${TARGET_PEM}.bak.$$"
TMP_CFG="${HAPROXY_CFG}.tmp.$$"

cleanup() {
  rm -f "$TMP_PEM" "$TMP_CFG" "$BACKUP_PEM"
}
trap cleanup EXIT

umask 077
cat "$FULLCHAIN" "$PRIVKEY" > "$TMP_PEM"
chmod 600 "$TMP_PEM"

# Verify expiry and certificate/private-key match BEFORE touching live PEM
openssl x509 -in "$TMP_PEM" -checkend 0 -noout >/dev/null
cert_pub="$(openssl x509 -in "$TMP_PEM" -pubkey -noout)"
key_pub="$(openssl pkey -in "$TMP_PEM" -pubout)"
if [[ -z "$cert_pub" || "$cert_pub" != "$key_pub" ]]; then
  echo "Renewed certificate and private key do not match in ${RENEWED_LINEAGE}" >&2
  exit 1
fi

# Validate candidate PEM against HAProxy config BEFORE swapping live PEM
sed "s|${TARGET_PEM}|${TMP_PEM}|g" "$HAPROXY_CFG" > "$TMP_CFG"
haproxy -c -q -f "$TMP_CFG"

had_backup=0
if [[ -f "$TARGET_PEM" ]]; then
  cp -p "$TARGET_PEM" "$BACKUP_PEM"
  chmod 600 "$BACKUP_PEM"
  had_backup=1
fi

mv -f "$TMP_PEM" "$TARGET_PEM"
if ! (haproxy -c -q -f "$HAPROXY_CFG" && systemctl reload t3-remote-control-haproxy.service); then
  if (( had_backup == 1 )); then
    mv -f "$BACKUP_PEM" "$TARGET_PEM"
  fi
  echo "HAProxy reload failed after certificate swap; rolled back to previous PEM." >&2
  exit 1
fi
HOOK
  chmod 755 /etc/letsencrypt/renewal-hooks/deploy/t3-remote-control.sh
fi

echo "Relay active on :${PUBLIC_PORT} -> 127.0.0.1:${VISITOR_PORT}"
