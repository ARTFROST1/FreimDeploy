#!/usr/bin/env bash
# ============================================================================
#  server-setup.sh — разовая подготовка сервера под новый сайт.
#  Запускать НА СЕРВЕРЕ от root (или через sudo). Идемпотентный.
#
#  Что делает:
#    • создаёт пользователя `deploy` (если его ещё нет);
#    • создаёт каталоги /var/www/<SITE> (и -src);
#    • для SSR — кладёт точечный sudoers на управление сервисом;
#    • НЕ трогает Caddyfile и systemd-юниты автоматически (чтобы не задеть
#      соседние сайты) — печатает, что добавить вручную.
#
#  Использование:
#    SITE_NAME=mysite DOMAIN=mysite.ru MODE=ssr PORT=4322 sudo -E bash server-setup.sh
#    SITE_NAME=mysite DOMAIN=mysite.ru MODE=static      sudo -E bash server-setup.sh
# ============================================================================
set -euo pipefail

SITE_NAME="${SITE_NAME:?Задайте SITE_NAME}"
DOMAIN="${DOMAIN:?Задайте DOMAIN}"
MODE="${MODE:-static}"
PORT="${PORT:-4321}"
DEPLOY_USER="${DEPLOY_USER:-deploy}"
ROOT="/var/www/${SITE_NAME}"
SRC="/var/www/${SITE_NAME}-src"

if [[ "$(id -u)" -ne 0 ]]; then echo "❌ Запустите от root (sudo)."; exit 1; fi

echo "── Пользователь ${DEPLOY_USER} ──"
if id "$DEPLOY_USER" &>/dev/null; then
  echo "уже существует — пропускаю."
else
  useradd -m -s /bin/bash "$DEPLOY_USER"
  echo "создан."
fi

echo "── Каталоги ──"
mkdir -p "$ROOT/dist" "$SRC"
chown -R "$DEPLOY_USER:$DEPLOY_USER" "$ROOT" "$SRC"
echo "$ROOT , $SRC → $DEPLOY_USER"

if [[ "$MODE" == "ssr" ]]; then
  echo "── sudoers (управление сервисом ${SITE_NAME}) ──"
  SUDOERS="/etc/sudoers.d/deploy-${SITE_NAME}"
  cat > "$SUDOERS" <<EOF
${DEPLOY_USER} ALL=(ALL) NOPASSWD: /usr/bin/systemctl restart ${SITE_NAME}
${DEPLOY_USER} ALL=(ALL) NOPASSWD: /usr/bin/systemctl start ${SITE_NAME}
${DEPLOY_USER} ALL=(ALL) NOPASSWD: /usr/bin/systemctl stop ${SITE_NAME}
${DEPLOY_USER} ALL=(ALL) NOPASSWD: /usr/bin/systemctl status ${SITE_NAME}
EOF
  chmod 0440 "$SUDOERS"
  visudo -cf "$SUDOERS"
  echo "$SUDOERS готов."

  echo "── Проверка порта ${PORT} ──"
  if ss -tlnp 2>/dev/null | grep -q ":${PORT} "; then
    echo "⚠️  Порт ${PORT} УЖЕ занят — выберите другой!"
  else
    echo "порт ${PORT} свободен."
  fi
fi

echo ""
echo "════════════════════════════════════════════════════════════════════"
echo "✅ Базовая подготовка готова. Дальше ВРУЧНУЮ:"
echo ""
if [[ "$MODE" == "ssr" ]]; then
  echo "  1) systemd-юнит: возьмите deploy/systemd/astro-site.service, замените"
  echo "     плейсхолдеры (SITE_NAME=${SITE_NAME}, PORT=${PORT}) и положите в"
  echo "     /etc/systemd/system/${SITE_NAME}.service, затем:"
  echo "       systemctl daemon-reload && systemctl enable ${SITE_NAME}"
  echo "  2) .env: создайте ${ROOT}/.env (chmod 600, chown ${DEPLOY_USER}) с"
  echo "     серверными переменными (TELEGRAM_*, и т.д.)."
  echo "  3) Caddy: добавьте SSR-блок из deploy/caddy/Caddyfile.snippet в"
  echo "     /etc/caddy/Caddyfile (reverse_proxy 127.0.0.1:${PORT})."
else
  echo "  1) Caddy: добавьте STATIC-блок из deploy/caddy/Caddyfile.snippet в"
  echo "     /etc/caddy/Caddyfile (file_server, root ${ROOT}/dist)."
fi
echo "  →  caddy validate --config /etc/caddy/Caddyfile && systemctl reload caddy"
echo "  →  затем локально: ./deploy/deploy.sh"
echo "════════════════════════════════════════════════════════════════════"
