#!/usr/bin/env bash
# ============================================================================
#  deploy.sh — сборка локально + доставка на сервер.
#  Поддерживает два режима (MODE в config.env):
#    static → rsync dist/ → сервер (Caddy раздаёт напрямую, без рестарта)
#    ssr    → tar dist/+манифесты → npm ci --omit=dev → systemctl restart
#
#  Использование:
#    cp deploy/config.env.example deploy/config.env  # заполнить один раз
#    ./deploy/deploy.sh
# ============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(dirname "$SCRIPT_DIR")"
CONFIG="$SCRIPT_DIR/config.env"

if [[ ! -f "$CONFIG" ]]; then
  echo "❌ Нет $CONFIG. Скопируйте config.env.example → config.env и заполните."
  exit 1
fi
# shellcheck disable=SC1090
source "$CONFIG"

: "${SSH_HOST:?}" "${SSH_USER:?}" "${SITE_NAME:?}" "${DOMAIN:?}" "${MODE:?}"
SSH_PORT="${SSH_PORT:-22}"
REMOTE_ROOT="${REMOTE_ROOT:-/var/www/${SITE_NAME}}"
SSH_TARGET="${SSH_USER}@${SSH_HOST}"
SSH="ssh -p ${SSH_PORT} ${SSH_TARGET}"

echo "🔨 Сборка ($MODE) для $DOMAIN…"
cd "$PROJECT_DIR"
npm run build

if [[ "$MODE" == "static" ]]; then
  echo "📤 rsync dist/ → ${SSH_TARGET}:${REMOTE_ROOT}/dist/"
  rsync -avz --delete -e "ssh -p ${SSH_PORT}" \
    dist/ "${SSH_TARGET}:${REMOTE_ROOT}/dist/"
  echo "✅ Статика доставлена (Caddy раздаёт её сразу, рестарт не нужен)."

elif [[ "$MODE" == "ssr" ]]; then
  : "${PORT:?PORT обязателен для MODE=ssr}"
  ARCHIVE="/tmp/${SITE_NAME}-deploy.tar.gz"
  echo "📦 Упаковка dist/ + манифестов…"
  tar czf "$ARCHIVE" dist/ package.json package-lock.json

  echo "📤 Загрузка на сервер…"
  scp -P "${SSH_PORT}" "$ARCHIVE" "${SSH_TARGET}:${REMOTE_ROOT}/"

  echo "🚀 Распаковка + prod-зависимости + рестарт…"
  # --no-same-owner: не тянуть UID с локальной машины (важно при деплое под root)
  $SSH "set -e; cd ${REMOTE_ROOT} && \
    tar xzf ${SITE_NAME}-deploy.tar.gz --no-same-owner && \
    rm ${SITE_NAME}-deploy.tar.gz && \
    npm ci --omit=dev --silent && \
    sudo systemctl restart ${SITE_NAME}"

  echo "🔎 Health-check…"
  sleep 3
  $SSH "systemctl is-active ${SITE_NAME} && \
    curl -s -o /dev/null -w 'Node: HTTP %{http_code}\n' http://127.0.0.1:${PORT}/"
  rm -f "$ARCHIVE"

else
  echo "❌ Неизвестный MODE='$MODE' (ожидается static|ssr)"; exit 1
fi

echo "🌐 Внешняя проверка…"
curl -s -o /dev/null -w "https://www.${DOMAIN}/ → HTTP %{http_code}\n" "https://www.${DOMAIN}/" || true
echo "Готово ✅"
