#!/usr/bin/env bash
# install-portal.sh — enables the Client Portal on a tarball install.
# The portal ships INSIDE the release (current/portal); this script only
# creates portal.env, the data dir and the systemd unit.
set -euo pipefail
RED='\033[0;31m'; GREEN='\033[0;32m'; CYAN='\033[0;36m'; NC='\033[0m'
log_ok()   { echo -e " ${GREEN}✅${NC} $1"; }
log_err()  { echo -e " ${RED}❌${NC} $1"; exit 1; }
log_info() { echo -e " ${CYAN}ℹ${NC}  $1"; }

INSTALL_DIR="/opt/frostdeploy"
DATA_DIR="/var/lib/frostdeploy-portal"
ENV_FILE="${DATA_DIR}/portal.env"
SERVICE_NAME="fd-portal"
FD_USER="frostdeploy"
PORTAL_PORT=9100

[[ $(id -u) -eq 0 ]] || log_err "Run as root"
[[ -f "${INSTALL_DIR}/current/portal/portal.js" ]] || log_err "No portal in current release — run install.sh / frostdeploy update first"

# Same layout prepare-host.sh creates (0750, owned by the panel user) — this
# script is the emergency CLI fallback, so it must not assume prepare-host.sh
# already ran.
install -d -m 750 -o "${FD_USER}" -g "${FD_USER}" "${DATA_DIR}"

if [[ -f "${ENV_FILE}" ]]; then
  log_ok "portal.env exists — preserving"
else
  # Create 600 BEFORE writing: `cat > file` then `chmod 600` leaves a window in
  # which the file exists at the default umask (0644) with PORTAL_SESSION_SECRET
  # and PORTAL_ENCRYPTION_KEY already inside it.
  install -m 600 /dev/null "${ENV_FILE}"
  cat > "${ENV_FILE}" <<EOF
NODE_ENV=production
# 127.0.0.1 only — the portal is reached through Caddy at cms.<domain> over
# HTTPS. :9100 is never opened in the firewall (audit C-2).
PORT=${PORTAL_PORT}
DATABASE_PATH=${DATA_DIR}/portal.db
PORTAL_SESSION_SECRET=$(openssl rand -hex 32)
PORTAL_ENCRYPTION_KEY=$(openssl rand -hex 32)
EOF
  chmod 600 "${ENV_FILE}"
  log_ok "portal.env created"
fi

install -m 644 "${INSTALL_DIR}/current/scripts/fd-portal.service" \
  "/etc/systemd/system/${SERVICE_NAME}.service"
install -m 755 "${INSTALL_DIR}/current/scripts/frostdeploy-portal" /usr/local/bin/frostdeploy-portal
systemctl daemon-reload
systemctl enable "${SERVICE_NAME}" --quiet
systemctl restart "${SERVICE_NAME}"
sleep 2
if systemctl is-active --quiet "${SERVICE_NAME}"; then
  log_ok "Portal running on :${PORTAL_PORT}"
  log_info "Primary path is the \"Enable CMS\" button in the panel UI; this script is the emergency CLI fallback."
else
  log_err "Portal failed to start: journalctl -u ${SERVICE_NAME} -n 50"
fi
