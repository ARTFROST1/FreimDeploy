#!/usr/bin/env bash
#
# FrostDeploy — target server bootstrap (V2).
# Run ONCE as root on a fresh Ubuntu 22+/Debian 12 VPS:
#
#   curl -fsSL .../bootstrap-server.sh | sudo bash -s -- \
#     --user frostdeploy --pubkey 'ssh-ed25519 AAAA... frostdeploy-myserver'
#
# Idempotent: safe to re-run. Installs node/caddy/git/rsync, creates the
# frostdeploy SSH user, and then applies the SINGLE security baseline from
# harden-host.sh (sshd, ufw, fail2ban, unattended-upgrades, journald, docker,
# file modes, validating sudo helpers + the sudoers whitelist).
#
# This script is also what the panel's "add server" flow drives: POST /api/servers
# returns exactly the `curl … | sudo bash -s -- --user … --pubkey …` line above,
# so a NEW server added through the UI gets the full baseline automatically. It is
# idempotent, so re-pasting the command on an existing server is safe and simply
# re-asserts the baseline.
#
# Everything security-related lives in harden-host.sh and NOWHERE else: the
# duplicated inline sshd/ufw/sudoers blocks that used to live here drifted out of
# sync with prepare-host.sh and with the code (audit C-3), which is how the
# control plane ended up the least hardened machine in the fleet.
#
set -euo pipefail

FD_USER="frostdeploy"
PUBKEY=""
NODE_MAJOR=22
NODE_MIN_VERSION=22.23.4
BASE_DIR="/srv/frostdeploy"
DRY_RUN=false
# Passed straight through to harden-host.sh. Unattended/CI callers add
# --no-revert-timer so the 5-minute sshd auto-revert is not armed with nobody
# around to cancel it.
HARDEN_ARGS=()
# --admin-key: ЛИЧНЫЙ публичный ключ владельца, страховка от «запереть себя»
# (§1.4). Пустой по умолчанию.
#
# Что именно страхуется. Этот скрипт отключает вход по ПАРОЛЮ, а ключ, который
# он к этому моменту уже положил, — ПАНЕЛЬНЫЙ: приватная половина лежит в базе
# панели, строка помечена `restrict,pty`, и владельцу с его ноутбука она не
# даёт ничего. Гейт `authorized_key_lines` в harden-host.sh при этом считает
# хост «с ключами» и честно снимает пароли — он проверяет, что вход останется
# У КОГО-ТО, а не у человека. Дальше у владельца, зашедшего по паролю,
# остаётся ровно один путь: VNC-консоль хостера.
#
# Аварийный доступ хостера остаётся ОСНОВНЫМ. Этот флаг его не заменяет
# (ключ можно потерять вместе с ноутбуком) — он даёт второй путь, который не
# требует ходить в чужую панель управления.
ADMIN_KEYS_LIST=()
ADMIN_KEYS="/root/.ssh/authorized_keys"

log()  { echo -e " \033[0;32m✔\033[0m $1"; }
warn() { echo -e " \033[1;33m!\033[0m $1"; }
fail() { echo -e " \033[0;31m✘\033[0m $1" >&2; exit 1; }

# Строка уезжает в /root/.ssh/authorized_keys, который читает sshd от root, —
# поэтому валидация тут не косметика, а граница.
#
# ОПЦИИ в формате authorized_keys стоят ПЕРЕД типом ключа (`command="…"`,
# `from="…"`, `environment="…"`). Значит требование «строка НАЧИНАЕТСЯ
# известным типом ключа» — это и есть запрет на их подмешивание: `command=`
# превратил бы вход владельца в запуск чужой команды. Второе требование —
# однострочность: перевод строки внутри значения добавил бы в файл целую
# лишнюю запись, то есть чужой ключ.
#
# Белый список типов, а не «что угодно до пробела»: неизвестный тип sshd
# молча проигнорирует, и владелец узнает об этом ровно тогда, когда ключ
# понадобится.
validate_admin_key() {
  local key="$1"
  [[ -n "$key" ]] || fail "--admin-key: пустое значение"
  [[ "$key" != *$'\n'* ]] || fail "--admin-key: ожидается ОДИН ключ одной строкой"
  [[ "$key" =~ ^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com)[[:space:]]+[A-Za-z0-9+/=]+([[:space:]].*)?$ ]] \
    || fail "--admin-key: это не похоже на публичный SSH-ключ. Ожидается содержимое ~/.ssh/id_ed25519.pub целиком, например: ssh-ed25519 AAAAC3Nz… you@laptop"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --user)    FD_USER="$2"; shift 2 ;;
    --pubkey)  PUBKEY="$2"; shift 2 ;;
    --dry-run) DRY_RUN=true; shift ;;
    --no-revert-timer) HARDEN_ARGS+=(--no-revert-timer); shift ;;
    # Повторяемый: ноутбук, второй ноутбук, аппаратный ключ. `shift 2` при
    # отсутствующем значении вернул бы ненулевой код и под `set -e` уронил
    # скрипт БЕЗ единого слова — поэтому значение проверяется до сдвига.
    --admin-key)
      [[ $# -ge 2 ]] || fail "--admin-key требует значение"
      validate_admin_key "$2"
      ADMIN_KEYS_LIST+=("$2")
      shift 2
      ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

[[ $(id -u) -eq 0 ]] || fail "Run as root"
[[ "$FD_USER" =~ ^[a-z_][a-z0-9_-]*$ ]] || fail "Invalid user name: $FD_USER"

# Кладёт ключи владельца в /root/.ssh/authorized_keys.
#
# БЕЗ `restrict,pty`, в отличие от панельного ключа. Это осознанно: панели
# нужен канал для команд, а владельцу — рабочая консоль, чтобы починить
# сервер. Ограниченный ключ восстановления — это ключ, которым нельзя
# восстановить.
#
# Идемпотентно (`grep -qF`): bootstrap переживает повторный запуск, и вторая
# копия той же строки — мусор в файле, который читает sshd.
install_admin_keys() {
  local key
  [[ ${#ADMIN_KEYS_LIST[@]} -gt 0 ]] || return 0
  # Каталог и файл создаются С НУЖНЫМ РЕЖИМОМ, а не «создать и потом chmod»:
  # sshd игнорирует authorized_keys, доступный на запись кому-то кроме
  # владельца, — окно с правами по umask здесь означало бы файл, который тихо
  # не работает. `-o/-g` не задаём: скрипт и так идёт от root (проверено
  # выше), а явная передача владельца ломала бы прогон функции в тестовой
  # песочнице без root.
  install -d -m 700 "$(dirname "${ADMIN_KEYS}")"
  [[ -f "${ADMIN_KEYS}" ]] || install -m 600 /dev/null "${ADMIN_KEYS}"
  for key in "${ADMIN_KEYS_LIST[@]}"; do
    grep -qF "${key}" "${ADMIN_KEYS}" 2>/dev/null && continue
    printf '%s\n' "${key}" >> "${ADMIN_KEYS}"
  done
  # Файл мог существовать ДО нас и принадлежать кому-то другому — тогда его
  # владелец правит то, чем входит root.
  chown root:root "${ADMIN_KEYS}"
  chmod 600 "${ADMIN_KEYS}"
  log "ключ владельца добавлен в ${ADMIN_KEYS} (${#ADMIN_KEYS_LIST[@]} шт., root по ключу)"
  warn "это ПОСТОЯННЫЙ root-доступ к серверу — потеряешь ключ, снимай строку руками"
}

# ── Security baseline assets ────────────────────────────────────────────────
# Запускается этот скрипт ИЗ РАСПАКОВАННОГО тарбола — так его зовёт
# `install.sh --server`, и это единственный публичный путь подготовки сервера
# (BKP-F27). Значит рядом есть и `scripts/`, и `vendor/`, и всё нужное берётся
# оттуда.
# Запасной канал для ассетов. По умолчанию ПУСТ, и это осознанно (PLT-F21):
# адрес `raw.githubusercontent.com/artfrost/frostdeploy` отдаёт 404 — такого
# репозитория нет и не было, — а у dist-репозитория (ARTFROST1/FreimDeploy)
# каталога `scripts/` нет вовсе: он публикует только install.sh. То есть
# запасной канал не работал никогда, зато исправно печатался в
# предупреждениях, посылая читателя по несуществующему адресу вместо
# настоящей причины («файла нет в релизе»). Единственный рабочий источник —
# подписанный тарбол. Переменную оставляем переопределяемой: у того, кто
# заведёт такой канал, всё заработает без правки скриптов.
FD_SCRIPTS_URL="${FD_SCRIPTS_URL:-}"

# Only trust a sibling directory when this file really was executed AS A FILE.
# Under `bash -s` BASH_SOURCE is empty and dirname would resolve to the operator's
# CWD — a stray harden-host.sh there must never be picked up and run as root.
SELF="${BASH_SOURCE[0]:-}"
SCRIPT_DIR=""
if [[ -n "$SELF" && -f "$SELF" ]]; then
  SCRIPT_DIR="$(cd "$(dirname "$SELF")" && pwd)"
fi

HARDEN_DIR=""
# fetch_baseline — stage harden-host.sh + helpers into a root-only 700 dir.
# The 700/root:root part matters: harden-host.sh refuses to install a root helper
# out of a tree that is writable by anyone but root, so a world-writable staging
# dir would (correctly) make it decline.
fetch_baseline() {
  local f ok=true
  [[ -n "$HARDEN_DIR" ]] && return 0
  HARDEN_DIR="$(mktemp -d /tmp/fd-baseline.XXXXXX)"
  chown root:root "$HARDEN_DIR"
  chmod 700 "$HARDEN_DIR"
  # fd-mtls is deliberately NOT staged here, unlike in prepare-host.sh: it guards
  # the PANEL's own domain, and this script provisions managed targets, which never
  # serve the panel. Adding it would put a CA private key on every managed host for
  # nothing.
  #
  # ── PLT-F21: список обязан совпадать с prepare-host.sh ────────────────────
  #
  # Этот список — ЕДИНСТВЕННЫЙ путь, которым файл попадает на хост:
  # `harden-host.sh` запускается ИЗ этого каталога и ищет ассеты по имени
  # рядом с собой, так что файл, не попавший сюда, для него не существует —
  # как бы честно он ни лежал в тарболе. Ровно этот урок записан в
  # `prepare-host.sh`: там однажды забыли `fd-mtls`, и он не поехал бы ни на
  # один сервер.
  #
  # Здесь та же ошибка была повторена шире. Живой прогон 2026-09-03: сервер,
  # подключённый штатным однострочником, получил ТРИ хелпера из девяти. Не
  # приехали `restic`, `sqlite3`, `fd-backup`, `fd-backup-config`,
  # `fd-restore-apply` и `fd-db` — то есть на управляемом сервере были
  # структурно невозможны бэкапы сайтов, управляемый PostgreSQL и
  # восстановление с панели. `harden-host.sh` про это предупреждал и даже
  # ставил себе FAIL, но некритичный, и bootstrap заканчивался словами
  # «Server is ready for FrostDeploy».
  local -a required=(harden-host.sh fd-install-unit fd-create-user fd-systemctl fd-run-build)
  # Необязательные — по тому же правилу, что и в prepare-host.sh: отсутствие
  # стоит бэкапов или управляемой БД, но НЕ базовой линии (sshd/ufw/fail2ban).
  # Менять эту границу нельзя: уронить харднинг из-за опциональной подсистемы
  # значит обменять реальную защиту на функцию, которой может не быть вовсе.
  # Съёмщик превью (ROADMAP §3.12) едет и сюда, хотя работает только на хосте
  # ПАНЕЛИ (`fd-screenshot-setup` отказывается ставиться там, где нет
  # /var/lib/frostdeploy). Причина ровно одна и практическая: `harden-host.sh`
  # — общий для обоих путей, и он безусловно пытается поставить эти три файла.
  # Не завези их сюда — и КАЖДЫЙ bootstrap управляемого сервера печатал бы три
  # предупреждения о том, что не поедут превью, которых там и не должно быть.
  # Предупреждение, которое всегда ложное, обесценивает соседние настоящие.
  # Цена — 25 КБ текста.
  local -a optional=(
    fd-backup fd-backup-config fd-restore-apply fd-db
    "fd-backup@.service" "fd-backup@.timer" "fd-backup-alert@.service"
    fd-screenshot-setup fd-screenshot-run "fd-screenshot@.service"
    # fd-selfupdate.service не ставится на управляемом сервере (гейт по флагу
    # хоста панели в harden-host.sh — сюда он не передаётся), в списке —
    # чтобы не печатать ложное предупреждение, как файлы съёмщика.
    "fd-selfupdate.service"
  )
  for f in "${required[@]}" "${optional[@]}"; do
    if [[ -n "$SCRIPT_DIR" && -f "${SCRIPT_DIR}/${f}" ]]; then
      install -o root -g root -m 700 "${SCRIPT_DIR}/${f}" "${HARDEN_DIR}/${f}"
    elif [[ -n "${FD_SCRIPTS_URL}" ]] \
      && curl -fsSL "${FD_SCRIPTS_URL}/${f}" -o "${HARDEN_DIR}/${f}" 2>/dev/null; then
      chown root:root "${HARDEN_DIR}/${f}"
      chmod 700 "${HARDEN_DIR}/${f}"
    elif [[ " ${required[*]} " == *" ${f} "* ]]; then
      ok=false
      warn "не удалось получить ${f} (нет в релизе рядом со скриптом)"
    else
      warn "${f} недоступен — бэкапы и управляемая БД на этом сервере не поедут"
    fi
  done
  # Вендоренные бинари. Их НЕТ и не может быть по curl (двоичный файл через
  # raw.githubusercontent не принести — об этом же сказано в шапке
  # install.sh), поэтому источник ровно один: подписанный тарбол, каталог
  # `vendor/` на уровень выше `scripts/`. Права 755, а не 700: их запускает
  # не только root, но и агент бэкапа.
  local vendor_dir="${SCRIPT_DIR}/../vendor"
  for f in restic sqlite3; do
    if [[ -n "$SCRIPT_DIR" && -x "${vendor_dir}/${f}" ]]; then
      install -o root -g root -m 755 "${vendor_dir}/${f}" "${HARDEN_DIR}/${f}"
    else
      warn "vendor/${f} нет в релизе — агент бэкапа на этом сервере не запустится"
    fi
  done
  [[ "$ok" == "true" ]]
}
# `return 0` обязателен: EXIT-трап, вернувший не-ноль, способен подменить код
# выхода скрипта.
cleanup_baseline() { [[ -n "${HARDEN_DIR:-}" ]] && rm -rf "${HARDEN_DIR}"; return 0; }
trap cleanup_baseline EXIT

# ── Dry run: report what WOULD happen, change nothing ───────────────────────
# For non-fresh servers: run with --dry-run first and read the report.
if [[ "$DRY_RUN" == "true" ]]; then
  echo ""
  echo "── DRY RUN: что сделает bootstrap на этом сервере ──"
  echo ""

  # shellcheck source=/dev/null
  source /etc/os-release
  echo "ОС: ${PRETTY_NAME}"

  for tool in node caddy git rsync python3; do
    if command -v "$tool" >/dev/null; then
      echo "✔ $tool уже установлен ($($tool --version 2>/dev/null | head -1 | head -c 40)) — не тронем"
    else
      echo "→ $tool будет установлен"
    fi
  done
  # Пакеты базовой линии: у них нет осмысленного `--version`, поэтому проверяем
  # через dpkg, а не command -v (fail2ban — это fail2ban-client, а
  # unattended-upgrades вообще не бинарь в PATH).
  for pkg in ufw fail2ban unattended-upgrades apt-listchanges; do
    if dpkg-query -W -f='${Status}' "$pkg" 2>/dev/null | grep -q "ok installed"; then
      echo "✔ $pkg уже установлен — не тронем"
    else
      echo "→ $pkg будет установлен (базовая линия безопасности)"
    fi
  done

  if id "$FD_USER" >/dev/null 2>&1; then
    echo "✔ пользователь $FD_USER уже существует — добавим только ключ"
  else
    echo "→ будет создан пользователь $FD_USER (домашняя папка /home/$FD_USER)"
  fi

  echo "→ будет подготовлена папка $BASE_DIR (только она; чужие папки не трогаются)"
  echo "→ будет применена базовая линия harden-host.sh:"
  echo "    • sshd: полный drop-in 90-frostdeploy.conf, key-only, нейтрализация"
  echo "      ранних drop-in'ов (50-cloud-init.conf перекрывал наши настройки)"
  echo "    • ufw: default DENY incoming / ALLOW outgoing, затем ТОЛЬКО 22/80/443"
  echo "    • fail2ban: jail sshd (aggressive) + caddy-auth по JSON-логам Caddy"
  echo "    • unattended-upgrades для -security/-updates, без авто-ребута"
  echo "    • journald: persistent, 500M, retention 1 месяц"
  echo "    • docker (если есть): цепочка DOCKER-USER, чтобы ufw снова стал"
  echo "      авторитетным для опубликованных портов контейнеров"
  echo "    • права: 750 на data-каталоги, 640 на *.db*, 600 на .env, 440 на sudoers.d"
  echo "→ будет ПЕРЕПИСАН /etc/sudoers.d/frostdeploy:"
  echo "    • УДАЛЯЮТСЯ гранты 'tee' и 'rm -f' на юниты, 'useradd fd-app-*',"
  echo "      'chown -R fd-app-*' и 'systemctl daemon-reload'"
  echo "    • остаются два root-owned валидирующих хелпера"
  echo "      (/usr/local/lib/frostdeploy/fd-install-unit, fd-create-user)"
  echo "      + fd-systemctl start|stop|restart|enable|disable fd-*"

  # The scary parts for a reused server: firewall and web ports
  echo ""
  echo "── Внимание для НЕсвежего сервера ──"

  # `ufw --force enable` НЕ сбрасывает политику по умолчанию: старая версия этого
  # скрипта только добавляла allow-правила и печатала «ufw: 22, 80, 443 only»,
  # хотя на хосте с 'default allow incoming' открытым оставалось ВСЁ. Поэтому
  # dry-run обязан сказать про смену политики прямым текстом.
  ufw_default="$(ufw status verbose 2>/dev/null | grep -m1 '^Default:' || true)"
  if [[ "$ufw_default" == *"deny (incoming)"* ]]; then
    echo "✔ политика ufw по умолчанию уже DENY incoming"
  else
    echo "! политика ufw по умолчанию СТАНЕТ DENY incoming / ALLOW outgoing"
    echo "  (сейчас: ${ufw_default:-ufw не активен или не установлен})"
  fi
  if command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then
    echo "✔ ufw уже активен — будут открыты 22,80,443, остальное закроется политикой"
  else
    echo "! будет включён файрвол ufw: останутся открыты ТОЛЬКО 22, 80, 443"
  fi
  echo "  Порты приложений (панель 9000, портал 9100, метрики) НЕ открываются никогда."
  echo "  Сейчас снаружи слушают (эти порты закроются, если не 22/80/443):"
  ss -tlnH 2>/dev/null | awk '{print $4}' | grep -vE '^(127\.|\[::1\])' | grep -oE '[0-9]+$' | sort -un \
    | while read -r p; do
        case "$p" in 22|80|443) echo "    :$p — останется открыт" ;; *) echo "    :$p — ЗАКРОЕТСЯ (вернуть: ufw allow $p/tcp)" ;; esac
      done

  web_owner="другой процесс"
  if pgrep -x caddy >/dev/null 2>&1; then web_owner="caddy"
  elif pgrep -x nginx >/dev/null 2>&1; then web_owner="nginx"
  elif pgrep -x apache2 >/dev/null 2>&1; then web_owner="apache2"
  fi
  for wp in 80 443; do
    if ss -tlnH 2>/dev/null | grep -qE ":${wp}\s" && [[ "$web_owner" != "caddy" ]]; then
      echo "! порт :$wp занят ($web_owner) — Caddy НЕ сможет принимать веб-трафик, пока тот не остановлен"
    fi
  done
  [[ "$web_owner" == "caddy" ]] && echo "✔ 80/443 обслуживает caddy — конфликтов нет"

  if grep -rqs "^PasswordAuthentication yes" /etc/ssh/sshd_config /etc/ssh/sshd_config.d/ 2>/dev/null; then
    echo "! вход по паролю сейчас РАЗРЕШЁН — будет отключён (вход только по ключам)."
    echo "  Убедись, что консоль хостера (VNC) доступна на случай потери ключей."
  else
    echo "✔ вход по паролю уже отключён"
  fi
  # Ключ, который скрипт кладёт сам, — панельный и ограниченный (restrict,pty),
  # владельцу он не даёт ничего. Поэтому dry-run обязан сказать про --admin-key
  # прямым текстом: именно здесь человек решает, оставлять ли себе вход.
  if [[ ${#ADMIN_KEYS_LIST[@]} -gt 0 ]]; then
    echo "✔ ключ владельца (--admin-key, ${#ADMIN_KEYS_LIST[@]} шт.) ляжет в ${ADMIN_KEYS}"
    echo "  — вход root по ключу, БЕЗ restrict: это путь восстановления."
  else
    echo "! ключ владельца НЕ задан (--admin-key). Ключ ${FD_USER} — панельный:"
    echo "  приватная половина в базе панели, строка помечена restrict,pty, тебе"
    echo "  он не даёт ничего. После прогона твой путь входа — только консоль"
    echo "  хостера. Свой ключ: --admin-key \"\$(cat ~/.ssh/id_ed25519.pub)\""
  fi
  echo "  Пароль root НЕ блокируется (никакого passwd -l root): VNC-консоль хостера"
  echo "  остаётся последним путём восстановления, если ключи потеряны."
  echo "  Правило для 22/tcp остаётся 'allow', а не 'limit': подмена правила для"
  echo "  SSH-порта — единственная операция, способная запереть снаружи посреди"
  echo "  выполнения, а брутфорс лучше режет fail2ban."

  # Точный отчёт по базовой линии даёт сам harden-host.sh — он единственный
  # знает состояние всех девяти шагов на этом хосте.
  if fetch_baseline; then
    echo ""
    echo "── harden-host.sh --dry-run (детальный отчёт по базовой линии) ──"
    # `< /dev/null` — см. пояснение у боевого вызова ниже.
    bash "${HARDEN_DIR}/harden-host.sh" \
      --user "$FD_USER" --base-dir "$BASE_DIR" --dry-run < /dev/null || true
  fi

  echo ""
  echo "Ничего не изменено. Запусти без --dry-run для установки."
  exit 0
fi

[[ -n "$PUBKEY" ]] || fail "--pubkey is required (the panel shows it when you add a server)"

# shellcheck source=/dev/null
source /etc/os-release
case "${ID}" in
  ubuntu) [[ "${VERSION_ID%%.*}" -ge 22 ]] || fail "Ubuntu 22.04+ required" ;;
  debian) [[ "${VERSION_ID%%.*}" -ge 12 ]] || fail "Debian 12+ required" ;;
  *) fail "Unsupported OS: ${PRETTY_NAME}" ;;
esac
log "OS: ${PRETTY_NAME}"

export DEBIAN_FRONTEND=noninteractive

# ── Packages ────────────────────────────────────────────────────────────────
apt-get update -qq
# fail2ban / unattended-upgrades / apt-listchanges едут в той же транзакции, что
# и всё остальное: harden-host.sh поставил бы их сам, но тогда мы платили бы за
# второй apt-get update. Он их просто пропустит как уже установленные.
apt-get install -y -qq ca-certificates curl gnupg git rsync ufw python3 python3-venv python3-pip \
  fail2ban unattended-upgrades apt-listchanges >/dev/null
log "Base packages (+fail2ban, unattended-upgrades, apt-listchanges)"
log "Python $(python3 --version)"

if ! command -v node >/dev/null \
  || ! dpkg --compare-versions "$(node -p 'process.versions.node')" ge "${NODE_MIN_VERSION}" \
  || ! dpkg --compare-versions "$(node -p 'process.versions.node')" lt "$((NODE_MAJOR + 1)).0.0"; then
  mkdir -p /etc/apt/keyrings
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key \
    | gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg --yes
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_${NODE_MAJOR}.x nodistro main" \
    > /etc/apt/sources.list.d/nodesource.list
  apt-get update -qq && apt-get install -y -qq nodejs >/dev/null
fi
dpkg --compare-versions "$(node -p 'process.versions.node')" ge "${NODE_MIN_VERSION}" \
  || fail "Node ${NODE_MIN_VERSION}+ required, installed $(node -v)"
dpkg --compare-versions "$(node -p 'process.versions.node')" lt "$((NODE_MAJOR + 1)).0.0" \
  || fail "Node ${NODE_MAJOR}.x required, installed $(node -v)"
log "Node $(node -v)"

corepack enable 2>/dev/null || true
corepack prepare pnpm@latest --activate 2>/dev/null || true
log "pnpm/yarn via corepack"

if ! command -v caddy >/dev/null; then
  apt-get install -y -qq debian-keyring debian-archive-keyring apt-transport-https >/dev/null
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
    | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg --yes
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
    > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -qq && apt-get install -y -qq caddy >/dev/null
fi
log "Caddy $(caddy version | head -c 20)"

# Caddy V2 model: config comes ONLY from the panel via admin API; --resume
# keeps the last loaded config across caddy restarts. No Caddyfile.
mkdir -p /var/lib/caddy /var/log/caddy /etc/systemd/system/caddy.service.d
# No --environ: it dumps the whole process environment into the journal.
# ExecReload overridden because the stock one reloads from a Caddyfile that does
# not exist in this model; must-revalidate also re-reads referenced files, which
# is what revoking a client certificate needs.
cat > /etc/systemd/system/caddy.service.d/override.conf <<'EOF'
[Service]
ExecStart=
ExecStart=/usr/bin/caddy run --resume
RuntimeDirectory=caddy
RuntimeDirectoryMode=0755
ExecReload=
ExecReload=/bin/sh -c 'if [ -S /run/caddy/admin.sock ]; then A="--unix-socket /run/caddy/admin.sock http://localhost"; else A="http://localhost:2019"; fi; curl -sf $A/config/ | curl -sf -X POST -H "Content-Type: application/json" -H "Cache-Control: must-revalidate" --data-binary @- $A/load'
EOF
systemctl daemon-reload
systemctl enable --now caddy
log "Caddy runs with --resume (panel-managed config)"

# ── FrostDeploy user + SSH key ──────────────────────────────────────────────
if ! id "$FD_USER" >/dev/null 2>&1; then
  # Группу заводим отдельно: `useradd --system` создаёт одноимённую сам и
  # падает с exit 9, если она уже есть. Осиротевшая группа остаётся после
  # любого ручного сноса клиентского сервера — а штатного сноса для него нет
  # вовсе (PLT-F14/F15, живой прогон 2026-09-03).
  groupadd --system -f "$FD_USER"
  useradd --system --gid "$FD_USER" --create-home --home-dir "/home/${FD_USER}" \
    --shell /bin/bash "$FD_USER"
fi
install -d -m 700 -o "$FD_USER" -g "$FD_USER" "/home/${FD_USER}/.ssh"
AUTH_KEYS="/home/${FD_USER}/.ssh/authorized_keys"
# restrict: no agent/port forwarding, no X11 — command execution only
KEY_LINE="restrict,pty ${PUBKEY}"
grep -qF "$PUBKEY" "$AUTH_KEYS" 2>/dev/null || echo "$KEY_LINE" >> "$AUTH_KEYS"
chown "$FD_USER:$FD_USER" "$AUTH_KEYS" && chmod 600 "$AUTH_KEYS"

# ── Доступ к журналу (MS-F9) ────────────────────────────────────────────────
# Панель читает логи проекта и сервиса командой `journalctl -u fd-<...>` ПОД
# ЭТИМ пользователем. Без членства в `systemd-journal` он видит только
# собственные сообщения, а вкладка «Логи» отвечает «Журнал юнита недоступен».
#
# Ровно этот урок уже выучен для хоста панели — `prepare-host.sh`, блок
# «Journal read access», с тем же комментарием. На ДОБАВЛЯЕМЫЙ сервер он не
# доехал, и логи любого проекта на втором сервере были недоступны с самого
# появления многосерверного режима (поймано живьём 2026-09-05 на MS-3:
# 148 — `groups=frostdeploy,systemd-journal,caddy`, 157 — без journal).
#
# Идемпотентно. Для СВЕЖЕГО сервера этого достаточно: панель ещё ни разу к
# нему не подключалась. А вот на уже подключённом хосте грант сам собой не
# заработает — исполнитель держит мультиплексированную SSH-сессию
# (ControlMaster, ControlPersist=300s), и старый master сохраняет прежний
# набор групп. Проверено живьём: после `usermod` вкладка логов ещё три
# перезагрузки страницы отвечала «недоступен», и починилась ровно после
# удаления сокета `~/.frostdeploy/mux/*` панельного пользователя (у панели
# HOME=/var/lib/frostdeploy, а не /home/frostdeploy).
if getent group systemd-journal >/dev/null 2>&1; then
  usermod -aG systemd-journal "$FD_USER"
fi

log "User ${FD_USER} + authorized_keys (restricted)"

# Страховка владельца — ДО харднинга, который снимает вход по паролю.
install_admin_keys

# ── Directories ─────────────────────────────────────────────────────────────
# 755, а не 750: Caddy работает под своим юзером и должен читать статику из
# current/ каждого проекта. Ограничение по проектам даёт per-site fd-* юзер.
install -d -m 755 -o "$FD_USER" -g "$FD_USER" "$BASE_DIR"
log "${BASE_DIR} ready"

# ── Security baseline ───────────────────────────────────────────────────────
# ВСЁ, что раньше было здесь вручную — sshd drop-in из 4 директив, три ufw allow
# без смены default-политики и sudoers с грантом 'tee' на юниты — заменено на
# harden-host.sh. Ни одного дубликата: это тот же файл, что применяется к
# control-plane из prepare-host.sh, поэтому рассинхрон невозможен по построению.
echo ""
echo "──────────────────────────────────────────────────────────────────────"
echo " ВНИМАНИЕ: сейчас будет отключён вход по ПАРОЛЮ (только SSH-ключи)."
echo ""
echo " Ключ ${FD_USER} уже установлен, панель не потеряет доступ. Но ЕСЛИ ТЫ"
echo " сам зашёл на этот сервер по паролю — после reload ты войдёшь только по"
echo " ключу. harden-host.sh вооружает авто-откат на 5 минут и печатает, что"
echo " именно проверить; если проверка не пройдёт, конфиг вернётся сам."
echo ""
echo " Пароль root НЕ блокируется — VNC-консоль хостера остаётся последним"
echo " путём восстановления."
echo "──────────────────────────────────────────────────────────────────────"
echo ""

if fetch_baseline; then
  # `< /dev/null`: under `curl … | sudo bash` this script's stdin IS the pipe that
  # bash is still reading itself from. A child that consumed even one byte of it
  # would truncate the rest of THIS script. harden-host.sh needs no stdin (its
  # heredocs supply their own) and checks `-t 1`, i.e. stdout, for the TTY.
  bash "${HARDEN_DIR}/harden-host.sh" \
    --user "$FD_USER" --base-dir "$BASE_DIR" \
    ${HARDEN_ARGS[0]+"${HARDEN_ARGS[@]}"} < /dev/null
  log "Security baseline applied (harden-host.sh)"
else
  fail "не удалось получить harden-host.sh — сервер НЕ захарднен. \
Файлы берутся из подписанного тарбола рядом со скриптом — запусти установку
через install.sh --server (он идемпотентный)."
fi

echo ""
echo "──────────────────────────────────────────────────"
echo " Server is ready for FrostDeploy."
echo " Return to the panel and press «Check connection»."
echo "──────────────────────────────────────────────────"
