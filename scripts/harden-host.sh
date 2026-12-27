#!/usr/bin/env bash
#
# harden-host.sh — единая базовая линия безопасности хоста FrostDeploy.
#
# ─── Зачем этот файл существует ──────────────────────────────────────────────
#
# Аудит 2026-07-30 (docs/SECURITY-AUDIT-2026-07-30.md, §4) вскрыл структурный
# перекос: FrostDeploy УМЕЕТ хардненинг — bootstrap-server.sh ставит key-only
# SSH, ufw и sudoers, — но запускается он ТОЛЬКО против управляемых целей.
# На самом control-plane он не запускался ни разу, а prepare-host.sh, который
# как раз готовит control-plane, не применял из базовой линии ничего.
# Итог: самая ценная машина в парке была самой незахардненной.
#
# Поэтому базовая линия живёт здесь, в одном файле, и вызывается ОБОИМИ
# скриптами: bootstrap-server.sh (удалённая цель) и prepare-host.sh
# (control-plane, в том числе на каждом `frostdeploy update`).
#
# Скрипт идемпотентный: повторный запуск ничего не ломает и печатает, что уже
# в порядке. Его нужно ЗАПУСКАТЬ (bash harden-host.sh …), а не source'ить —
# он держит собственные log-хелперы и собственный `set -euo pipefail`.
#
# ─── Про scripts/dist/ ───────────────────────────────────────────────────────
#
# scripts/dist/ — это трекаемый исходник для релизного тарбола (см. .gitignore),
# а не артефакт сборки. build/assemble.sh делает `cp scripts/dist/*` в
# staged scripts/, поэтому этот файл и оба хелпера лежат в dist/ СИМЛИНКАМИ на
# ../: cp разыменовывает симлинки из командной строки, так что в тарбол попадает
# реальное содержимое, а копия остаётся ровно одна. Дублировать 950 строк
# базовой линии было бы ровно тем рассинхроном, который этот файл и устраняет.
#
# ─── Что делает ──────────────────────────────────────────────────────────────
#   1. пакеты: fail2ban, unattended-upgrades, apt-listchanges
#   2. unattended-upgrades: 20auto-upgrades + 51frostdeploy-unattended
#   3. journald: persistent, 500M, retention 1 month, без syslog
#   4. ufw: default DENY incoming / ALLOW outgoing, затем ТОЛЬКО 22/80/443
#      (443 и по UDP — это HTTP/3, который Caddy анонсирует сам)
#   5. sshd: полный drop-in 90-frostdeploy.conf + нейтрализация ранних drop-in'ов
#      (+ авто-откат через systemd-run на 5 минут, защита от запирания)
#   6. fail2ban: jail sshd (aggressive) + jail caddy-auth по JSON-логам Caddy
#   7. docker (если есть): цепочка DOCKER-USER, чтобы ufw снова стал авторитетным
#   8. права: 750 на data-каталоги, 640 на *.db*, 600 на .env, 440 на sudoers.d
#      + валидирующие хелперы fd-install-unit / fd-create-user и новый sudoers
#      + подсистема бэкапов: юзер fd-backup, /etc/frostdeploy/backup (0700),
#        /var/lib/frostdeploy-backup (0750), агент fd-backup, хелпер
#        fd-backup-config, вендоренные restic/sqlite3 и три юнита (без
#        включения таймеров — их включает провижининг с панели)
#   9. verification gate: PASS/FAIL по каждому пункту
#
# ─── Флаги ───────────────────────────────────────────────────────────────────
#   --user <name>        сервисный пользователь (по умолчанию frostdeploy)
#   --base-dir <path>    корень деплоев (по умолчанию /srv/frostdeploy)
#   --data-dir <path>    дополнительный каталог данных (можно повторять)
#   --dry-run            только отчёт: что именно изменится, ничего не менять
#   --no-revert-timer    не вооружать авто-откат sshd (unattended/CI)
#   --revert-timer       вооружать даже без TTY
#   --strict             любой FAIL в verification gate → выход с кодом 1
#   --allow-password-lockout
#                        снимать вход по паролю ДАЖЕ если на хосте нет ни
#                        одного authorized_keys. По умолчанию скрипт этого
#                        не делает: он бы отрезал единственный путь входа
#                        (PLT-F1, живой прогон 2026-08-30)
#   --owner-ip <адрес>   добавить адрес или подсеть в fail2ban `ignoreip` —
#                        этот источник не банится НИКОГДА. Флаг повторяемый
#                        (например IPv4 и IPv6 разом); то же через переменную
#                        FD_OWNER_IP (адреса через пробел).
#
#                        ПО УМОЛЧАНИЮ ВЫКЛЮЧЕН, И ЭТО НАМЕРЕННО. У домашнего
#                        провайдера адрес динамический, а протухшая запись в
#                        `ignoreip` — дыра, про которую через месяц никто не
#                        помнит: адрес уедет к другому абоненту, и перебор с
#                        него перестанут банить ровно тогда, когда это нужнее
#                        всего. Указывай только СТАТИЧЕСКИЙ адрес (офис, VPN,
#                        второй VDS) и убирай запись, как только он перестал
#                        быть твоим. Без флага владельца от собственного бана
#                        защищают другие вещи: bantime джейла панели 30 минут,
#                        а сам джейл считает отказом только 401 (QA F-27).
#   --no-swap            не заводить файл подкачки на малопамятном хосте
#                        (то же через FD_NO_SWAP=1). По умолчанию скрипт его
#                        заводит: тариф «1 ГБ» — это ~960 МиБ, панель ест ~400
#                        МБ до первой сборки, и `npm run build` там падает по
#                        OOM (PLT-F6). Файл создаётся ТОЛЬКО если своего swap
#                        нет вовсе и на диске остаётся запас; любая осечка —
#                        предупреждение и уборка за собой, не выход
#   --panel-host         этот вызов — на хосте ПАНЕЛИ (ставит его
#                        `prepare-host.sh`; `bootstrap-server.sh` для
#                        управляемых серверов флаг НЕ передаёт — тоже через
#                        FD_PANEL_HOST=1). Единственный признак, по которому
#                        секция 9 (в самом конце скрипта) решает, ставить ли
#                        браузер для превью самой: без него автоустановка
#                        молчит, даже если `fd-screenshot-setup` и памяти
#                        достаточно
#   --no-screenshots     не ставить браузер для превью самостоятельно на
#                        хосте панели (то же через FD_NO_SCREENSHOTS=1). По
#                        умолчанию, на хосте панели и при памяти от 1.5 ГиБ,
#                        секция 9 ставит его сама (best-effort, с границами
#                        по времени — см. её же комментарий) — решение
#                        владельца 06.09.2026 (ROADMAP §3.12): ручная команда
#                        `sudo fd-screenshot-setup --install` осталась, но
#                        продакшн неделями простаивал без превью именно
#                        потому, что её никто не выполнил. Отказ ЗАПОМИНАЕТСЯ
#                        файлом `/etc/frostdeploy/no-screenshots` — без него
#                        следующий `frostdeploy update` без объяснимой причины
#                        поставил бы браузер заново; снимается сентинел
#                        командой `sudo fd-screenshot-setup --install`
#
set -euo pipefail

# ─── Параметры ───────────────────────────────────────────────────────────────
FD_USER="${FD_USER:-frostdeploy}"
BASE_DIR="${FD_BASE_DIR:-/srv/frostdeploy}"
DATA_DIRS=("/var/lib/frostdeploy" "/var/lib/frostdeploy-portal")
ENV_FILES=("/opt/frostdeploy/.env" "/var/lib/frostdeploy-portal/portal.env")
# Внутренняя сеть платформы (WireGuard): никогда не банится fail2ban и
# возвращается RETURN в DOCKER-USER.
TRUSTED_NET="10.10.0.0/24"
SSH_PORT=22
DRY_RUN=false
REVERT_TIMER="auto"     # auto | yes | no
STRICT=false
ALLOW_PASSWORD_LOCKOUT="${FD_ALLOW_PASSWORD_LOCKOUT:-false}"
# Выставляется в секции 5, когда ключей на хосте нет: пароли оставлены
# включёнными, и verification gate не должен считать это провалом.
KEEP_PASSWORD_LOGIN=false
# Адреса владельца для fail2ban `ignoreip` (--owner-ip / FD_OWNER_IP).
# Пустой список — дефолт, и это решение, а не забывчивость: см. справку флага.
OWNER_IPS=()
if [[ -n "${FD_OWNER_IP:-}" ]]; then
  read -r -a OWNER_IPS <<<"${FD_OWNER_IP}"
fi
# Заводить ли файл подкачки на малопамятном хосте (секция 3d, PLT-F6).
MAKE_SWAP=true
if [[ -n "${FD_NO_SWAP:-}" ]]; then MAKE_SWAP=false; fi
# Этот вызов — на хосте панели? (секция 9, автоустановка съёмщика превью).
# Ставит `prepare-host.sh`; `bootstrap-server.sh` для управляемых серверов —
# намеренно нет.
#
# Лазейка через ОКРУЖЕНИЕ, и почему она не страшна. `FD_PANEL_HOST=1`,
# экспортированный в шелле оператора, наследуется ЛЮБЫМ дочерним процессом —
# в том числе `harden-host.sh`, вызванным изнутри `bootstrap-server.sh` для
# УПРАВЛЯЕМОГО сервера, который сам этот флаг никогда не передаёт. От
# автоустановки браузера на чужом клиентском сервере в этом случае спасает
# ВТОРОЙ, независимый гейт — `require_panel_host` внутри самого
# `fd-screenshot-setup`: он проверяет РЕАЛЬНОЕ состояние хоста (существующий
# `/var/lib/frostdeploy` и юзера `FD_USER`), а не переданный флаг, и на
# управляемом сервере (не хосте панели) их обычно нет.
PANEL_HOST=false
if [[ -n "${FD_PANEL_HOST:-}" ]]; then PANEL_HOST=true; fi
# Ставить ли браузер для превью самостоятельно на хосте панели (секция 9).
INSTALL_SCREENSHOTS=true
if [[ -n "${FD_NO_SCREENSHOTS:-}" ]]; then INSTALL_SCREENSHOTS=false; fi

while [[ $# -gt 0 ]]; do
  case "$1" in
    --user)             FD_USER="$2"; shift 2 ;;
    --base-dir)         BASE_DIR="$2"; shift 2 ;;
    --data-dir)         DATA_DIRS+=("$2"); shift 2 ;;
    --dry-run)          DRY_RUN=true; shift ;;
    --no-revert-timer)  REVERT_TIMER="no"; shift ;;
    --revert-timer)     REVERT_TIMER="yes"; shift ;;
    --strict)           STRICT=true; shift ;;
    --allow-password-lockout) ALLOW_PASSWORD_LOCKOUT=true; shift ;;
    --owner-ip)         OWNER_IPS+=("$2"); shift 2 ;;
    --no-swap)          MAKE_SWAP=false; shift ;;
    --panel-host)       PANEL_HOST=true; shift ;;
    --no-screenshots)   INSTALL_SCREENSHOTS=false; shift ;;
    # Печатаем весь ведущий блок комментариев целиком, а не фиксированный
    # диапазон строк: диапазон разъезжается при каждой правке заголовка.
    -h|--help)          awk 'NR>1 { if ($0 !~ /^#/) exit; print }' "$0"; exit 0 ;;
    *) echo "harden-host: unknown option: $1" >&2; exit 1 ;;
  esac
done

# ─── Логи (стиль install.sh) ─────────────────────────────────────────────────
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; CYAN='\033[0;36m'
BOLD='\033[1m'; NC='\033[0m'
log_ok()   { echo -e " ${GREEN}✅${NC} $1"; }
log_warn() { echo -e " ${YELLOW}⚠️${NC}  $1"; }
log_info() { echo -e " ${CYAN}ℹ${NC}  $1"; }
log_err()  { echo -e " ${RED}❌${NC} $1" >&2; exit 1; }
log_skip() { echo -e " ${GREEN}✔${NC}  $1"; }
log_plan() { echo -e " ${CYAN}→${NC}  $1"; }
section()  { echo ""; echo -e "${BOLD}── $1 ──${NC}"; }

[[ ${EUID} -eq 0 ]] || log_err "harden-host: запускать только под root"
[[ "${FD_USER}" =~ ^[a-z_][a-z0-9_-]*$ ]] || log_err "недопустимое имя пользователя: ${FD_USER}"
[[ "${BASE_DIR}" == /* ]] || log_err "--base-dir должен быть абсолютным путём"

# valid_ignoreip <значение> — адрес или подсеть для fail2ban `ignoreip`.
#
# Значение уезжает СТРОКОЙ в /etc/fail2ban/jail.d/*.local, который читает
# root-демон, поэтому проверка идёт БЕЛЫМ СПИСКОМ форм, а не «на отсутствие
# плохого»: пробел или перевод строки внутри значения — это уже вторая
# директива в чужом файле.
#
# Классы POSIX, а не диапазоны вроде `[0-9a-f]`: диапазоны сравниваются по
# коллации локали (инвариант BKP-F6, docs/map/security.md), а `[[:digit:]]` и
# `[[:xdigit:]]` — нет. Точности IPv6 тут не требуется: адрес всё равно
# разбирает сам fail2ban, задача проверки — не пустить в файл ничего, кроме
# hex-цифр, двоеточий и маски.
valid_ignoreip() {
  local v="$1"
  [[ -n "${v}" ]] || return 1
  if [[ "${v}" =~ ^[[:digit:]]{1,3}(\.[[:digit:]]{1,3}){3}(/[[:digit:]]{1,2})?$ ]]; then
    return 0
  fi
  if [[ "${v}" == *:* && "${v}" =~ ^[[:xdigit:]:]+(/[[:digit:]]{1,3})?$ ]]; then
    return 0
  fi
  return 1
}

# Проверка под `if`, а не голым циклом: раскрытие пустого массива под `set -u`
# — это «unbound variable» на bash до 4.4, и скрипт умирал бы на хосте, где
# флагом никто не пользовался.
if [[ ${#OWNER_IPS[@]} -gt 0 ]]; then
  for ip in "${OWNER_IPS[@]}"; do
    valid_ignoreip "${ip}" || log_err "--owner-ip: '${ip}' не похож на адрес или подсеть"
  done
  # Предупреждение, а не info, и печатается КАЖДЫЙ прогон: запись в ignoreip
  # переживает и релизы, и смену провайдера — про неё обязаны спотыкаться.
  log_warn "fail2ban никогда не забанит: ${OWNER_IPS[*]}"
  log_warn "  проверь, что эти адреса всё ещё твои — динамический адрес уезжает к чужому"
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Источник ассетов, когда скрипт пришёл через `curl | bash` и рядом файлов нет.
# Тот же репозиторий и тот же TLS-канал, что и у самого bootstrap-server.sh
# (server/src/routes/servers.ts формирует ровно такую команду).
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
WORKDIR="$(mktemp -d /tmp/fd-harden.XXXXXX)"
chmod 700 "${WORKDIR}"
trap 'rm -rf "${WORKDIR}"' EXIT

CHANGED_SSHD=false
VERIFY_FAILS=0
VERIFY_CRIT=0

# ─── Утилиты ─────────────────────────────────────────────────────────────────

# install_file <path> <mode> — содержимое на stdin.
# Всегда возвращает 0 (иначе `set -e` убил бы скрипт на первом же файле, который
# уже в порядке) и выставляет FD_FILE_CHANGED=true/false — по нему вызывающий код
# решает, нужен ли reload сервиса.
FD_FILE_CHANGED=false
install_file() {
  local path="$1" mode="$2" tmp cur_mode
  FD_FILE_CHANGED=false
  tmp="${WORKDIR}/staged.$$"
  cat > "${tmp}"
  if [[ -f "${path}" ]] && cmp -s "${tmp}" "${path}"; then
    cur_mode="$(stat -c '%a' "${path}" 2>/dev/null || echo '')"
    if [[ "${cur_mode}" == "${mode#0}" ]]; then
      rm -f "${tmp}"
      log_skip "${path} — уже актуален"
      return 0
    fi
  fi
  FD_FILE_CHANGED=true
  if [[ "${DRY_RUN}" == "true" ]]; then
    log_plan "будет записан ${path} (${mode}, root:root)"
    rm -f "${tmp}"
    return 0
  fi
  install -D -o root -g root -m "${mode}" "${tmp}" "${path}"
  rm -f "${tmp}"
  log_ok "${path} записан"
  return 0
}

# do_run <описание> <команда…> — выполняет или печатает в dry-run.
do_run() {
  local desc="$1"; shift
  if [[ "${DRY_RUN}" == "true" ]]; then
    log_plan "${desc}"
    return 0
  fi
  "$@"
  log_ok "${desc}"
}

# find_asset <имя> — путь к файлу из scripts/ рядом со скриптом, иначе скачать.
#
# FD_ASSET_NO_FETCH=true отключает докачку. Это нужно для вендоренных БИНАРЕЙ
# (restic, sqlite3): они едут только в подписанном тарболе, с пином SHA256,
# проверенным в CI. Докачать их «тем же TLS-каналом» нельзя — в git-репозитории
# их нет, и любой ответ 200 по такому URL означал бы, что на клиентский хост
# приехал бинарь неизвестного происхождения. Скрипты — другое дело: они и есть
# содержимое репозитория.
FD_ASSET_NO_FETCH=false
find_asset() {
  local name="$1"
  if [[ -f "${SCRIPT_DIR}/${name}" ]]; then
    printf '%s\n' "${SCRIPT_DIR}/${name}"
    return 0
  fi
  if [[ -f "${WORKDIR}/${name}" ]]; then
    printf '%s\n' "${WORKDIR}/${name}"
    return 0
  fi
  [[ "${FD_ASSET_NO_FETCH}" == "true" ]] && return 1
  if [[ -n "${FD_SCRIPTS_URL}" ]] && command -v curl >/dev/null 2>&1 \
     && curl -fsSL "${FD_SCRIPTS_URL}/${name}" -o "${WORKDIR}/${name}" 2>/dev/null; then
    printf '%s\n' "${WORKDIR}/${name}"
    return 0
  fi
  return 1
}

# sshd_effective — эффективный конфиг sshd.
# `sshd -T` без -C падает («Match directive without user/host/addr») на образах
# хостеров, где в sshd_config есть Match-блок. Пустой вывод нельзя трактовать как
# «пароли включены» — иначе verification gate выдал бы ложный критичный FAIL и
# уронил провижининг. Поэтому второй заход с -C, а решение по пустому выводу
# принимает вызывающий код.
sshd_effective() {
  sshd -T 2>/dev/null \
    || sshd -T -C user=root,host=localhost,addr=127.0.0.1 2>/dev/null \
    || true
}

# replace_marked_block <файл> <маркер> — содержимое на stdin.
# Идемпотентно заменяет участок между «# BEGIN <маркер>» и «# END <маркер>»,
# добавляя его в конец файла, если маркеров ещё нет.
replace_marked_block() {
  local file="$1" marker="$2" body out
  body="${WORKDIR}/block.$$"
  cat > "${body}"
  out="${WORKDIR}/out.$$"
  {
    if [[ -f "${file}" ]]; then
      awk -v b="# BEGIN ${marker}" -v e="# END ${marker}" '
        $0 == b { skip = 1 }
        skip == 0 { print }
        $0 == e { skip = 0 }
      ' "${file}"
    fi
    echo "# BEGIN ${marker}"
    cat "${body}"
    echo "# END ${marker}"
  } > "${out}"
  if [[ -f "${file}" ]] && cmp -s "${out}" "${file}"; then
    rm -f "${body}" "${out}"
    return 1
  fi
  if [[ "${DRY_RUN}" == "true" ]]; then
    rm -f "${body}" "${out}"
    return 0
  fi
  cat "${out}" > "${file}"
  rm -f "${body}" "${out}"
  return 0
}

# ═══════════════════════════════════════════════════════════════════════════
section "1. Пакеты"
# ═══════════════════════════════════════════════════════════════════════════
# Одна apt-транзакция: bootstrap-server.sh складывает сюда же свой базовый
# набор, чтобы не платить дважды за apt-get update.
export DEBIAN_FRONTEND=noninteractive
NEED_PKGS=()
# ufw и rsync попали сюда после установки на по-настоящему чистый Debian 12:
# их ставил только bootstrap-server.sh (путь управляемого сервера), а на хосте
# панели их не было ни у кого. Без ufw секция файрвола молча пропускалась, и
# итоговая проверка честно сообщала «файрвол не под контролем FrostDeploy» —
# то есть базовая линия объявлялась, но не достигалась. rsync нужен выкладке
# guest-сайтов (guest-режим выведен из эксплуатации 2026-08-13, но существующие
# guest-сайты обслуживаются); его отсутствие всплыло бы при первом таком деплое.
for pkg in fail2ban unattended-upgrades apt-listchanges ufw rsync; do
  if dpkg-query -W -f='${Status}' "${pkg}" 2>/dev/null | grep -q "ok installed"; then
    log_skip "${pkg} уже установлен"
  else
    NEED_PKGS+=("${pkg}")
  fi
done
if [[ ${#NEED_PKGS[@]} -gt 0 ]]; then
  if [[ "${DRY_RUN}" == "true" ]]; then
    log_plan "будут установлены пакеты: ${NEED_PKGS[*]}"
  else
    apt-get update -qq
    # `</dev/null` и APT_LISTCHANGES_FRONTEND — та же защита, что у
    # `apt_get()` в fd-screenshot-setup (см. разбор зависания продакшна
    # 06.09.2026 ниже, drop-in listchanges): apt в середине
    # `frostdeploy update` не имеет права ждать человека, даже если
    # обновление запущено из живого терминала владельца.
    APT_LISTCHANGES_FRONTEND=none NEEDRESTART_MODE=a NEEDRESTART_SUSPEND=1 \
      apt-get install -y -qq "${NEED_PKGS[@]}" >/dev/null </dev/null
    log_ok "установлены: ${NEED_PKGS[*]}"
  fi
fi

# apt-listchanges выше ставим МЫ — и вместе с ним приносим на хост его
# дефолт `frontend=pager`, то есть `less`, который ждёт нажатия `q`. Пока apt
# запускают без терминала, вывод сам падает в текст, и это незаметно; но
# `frostdeploy update` владелец запускает руками из своей SSH-сессии — и
# 06.09.2026 продакшн 203.31.40.195 встал на этом ровно посреди обновления:
# ни одной строки в `/var/log/dpkg.log`, у записи в `history.log` нет
# `End-Date`, а та же команда без tty прошла за 24 секунды. Наши скрипты
# теперь глушат хук переменной окружения, но чинить нужно и то, что мы
# принесли на хост: drop-in делает apt БЕЗОПАСНЫМ и для ручного
# `apt install`, который завтра запустит владелец. `text`, а не `none`:
# новости пакетов остаются в логе обновления, просто больше не ждут читателя.
if dpkg-query -W -f='${Status}' apt-listchanges 2>/dev/null | grep -q "ok installed"; then
  install -d -m 0755 /etc/apt/listchanges.conf.d 2>/dev/null || true
  install_file /etc/apt/listchanges.conf.d/90-frostdeploy.conf 0644 <<'EOF'
# Managed by FrostDeploy harden-host.sh
[apt]
frontend=text
EOF
fi

# ═══════════════════════════════════════════════════════════════════════════
section "2. Автообновления безопасности (unattended-upgrades)"
# ═══════════════════════════════════════════════════════════════════════════
# Аудит C-6: на живом хосте висело 15 security-обновлений, включая
# openssl 3.0.9 → 3.0.18 на машине, терминирующей TLS клиентских сайтов.
install_file /etc/apt/apt.conf.d/20auto-upgrades 0644 <<'EOF'
// Managed by FrostDeploy harden-host.sh
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Download-Upgradeable-Packages "1";
APT::Periodic::Unattended-Upgrade "1";
APT::Periodic::AutocleanInterval "7";
EOF

install_file /etc/apt/apt.conf.d/51frostdeploy-unattended 0644 <<'EOF'
// Managed by FrostDeploy harden-host.sh
// Origins-Pattern для -security и -updates. Оба дистрибутива описаны в одном
// файле: несуществующий origin просто не совпадёт ни с одним пакетом.
Unattended-Upgrade::Origins-Pattern {
        "origin=Debian,codename=${distro_codename},label=Debian";
        "origin=Debian,codename=${distro_codename},label=Debian-Security";
        "origin=Debian,codename=${distro_codename}-security,label=Debian-Security";
        "origin=Debian,codename=${distro_codename}-updates";
        "o=Ubuntu,a=${distro_codename}-security";
        "o=Ubuntu,a=${distro_codename}-updates";
        "o=UbuntuESMApps,a=${distro_codename}-apps-security";
        "o=UbuntuESM,a=${distro_codename}-infra-security";
};
// Ребут никогда не автоматический: control-plane и клиентские сайты не должны
// уезжать в перезагрузку без человека. Ядро обновится, ребут — руками.
Unattended-Upgrade::Automatic-Reboot "false";
Unattended-Upgrade::Remove-Unused-Kernel-Packages "true";
Unattended-Upgrade::Remove-Unused-Dependencies "false";
// По одному пакету за шаг: прерванный apt не оставляет систему в полусобранном
// состоянии.
Unattended-Upgrade::MinimalSteps "true";
Unattended-Upgrade::SyslogEnable "true";
Unattended-Upgrade::Mail "";
EOF

if [[ "${DRY_RUN}" == "true" ]]; then
  if systemctl is-enabled unattended-upgrades >/dev/null 2>&1; then
    log_skip "unattended-upgrades уже включён"
  else
    log_plan "будет включён unattended-upgrades (systemctl enable --now)"
  fi
elif systemctl enable --now unattended-upgrades >/dev/null 2>&1; then
  log_ok "unattended-upgrades включён"
else
  log_warn "не удалось включить unattended-upgrades — проверь вручную"
fi

# ═══════════════════════════════════════════════════════════════════════════
section "3. journald"
# ═══════════════════════════════════════════════════════════════════════════
# На живом хосте журнал разросся до 1.6 ГБ без лимита. ForwardToSyslog=no
# убирает вторую копию всех логов — поэтому jail sshd ниже читает journald
# (backend = systemd), а НЕ /var/log/auth.log, который перестанет наполняться.
JOURNALD_CHANGED=false
install_file /etc/systemd/journald.conf.d/90-frostdeploy.conf 0644 <<'EOF'
# Managed by FrostDeploy harden-host.sh
[Journal]
Storage=persistent
SystemMaxUse=500M
SystemMaxFileSize=50M
MaxRetentionSec=1month
ForwardToSyslog=no
EOF
if [[ "${FD_FILE_CHANGED}" == "true" ]]; then JOURNALD_CHANGED=true; fi

if ! getent group systemd-journal >/dev/null 2>&1; then
  log_warn "группы systemd-journal нет — /var/log/journal не настраиваем"
elif [[ -d /var/log/journal ]]; then
  cur="$(stat -c '%a %U:%G' /var/log/journal)"
  if [[ "${cur}" != "2755 root:systemd-journal" ]]; then
    do_run "/var/log/journal → 2755 root:systemd-journal (было: ${cur})" \
      install -d -m 2755 -o root -g systemd-journal /var/log/journal
    JOURNALD_CHANGED=true
  else
    log_skip "/var/log/journal — права уже 2755 root:systemd-journal"
  fi
else
  do_run "создан /var/log/journal (2755 root:systemd-journal)" \
    install -d -m 2755 -o root -g systemd-journal /var/log/journal
  JOURNALD_CHANGED=true
fi

if [[ "${JOURNALD_CHANGED}" == "true" ]]; then
  do_run "systemd-journald перезапущен (новые лимиты применены)" \
    systemctl restart systemd-journald
fi

# ═══════════════════════════════════════════════════════════════════════════
section "3b. systemd-resolved: LLMNR и mDNS"
# ═══════════════════════════════════════════════════════════════════════════
# LLMNR держит 5355/tcp и 5355/udp на ВСЕХ интерфейсах, включая внешний. Это
# протокол обнаружения имён в локальной сети — на публичном сервере он не нужен
# ни для чего, а даёт лишнюю поверхность и участвует в отражённых/усиленных
# атаках. Verification gate ниже ловит 5355 как лишний слушающий порт, так что
# без этого шага он всегда возвращает FAIL.
if ! systemctl list-unit-files systemd-resolved.service >/dev/null 2>&1 \
   || ! systemctl is-enabled systemd-resolved >/dev/null 2>&1; then
  log_skip "systemd-resolved не используется — LLMNR настраивать не нужно"
else
  RESOLVED_CHANGED=false
  install_file /etc/systemd/resolved.conf.d/90-frostdeploy.conf 0644 <<'EOF'
# Managed by FrostDeploy harden-host.sh
[Resolve]
# Оба протокола — обнаружение имён в локальной сети. Публичному серверу не нужны,
# а слушают на внешнем интерфейсе (5355).
LLMNR=no
MulticastDNS=no
EOF
  if [[ "${FD_FILE_CHANGED}" == "true" ]]; then RESOLVED_CHANGED=true; fi
  if [[ "${RESOLVED_CHANGED}" == "true" ]]; then
    do_run "systemd-resolved перезапущен (LLMNR/mDNS выключены, 5355 закрыт)" \
      systemctl restart systemd-resolved
  fi
fi

# ═══════════════════════════════════════════════════════════════════════════
section "3c. Синхронизация времени (NTP)"
# ═══════════════════════════════════════════════════════════════════════════
# На чистом Debian 12 не установлено НИ ОДНОГО демона времени: systemd-timesyncd
# — отдельный пакет, и его нет в базовом образе. Часы свободно уплывают. На
# живом хосте панели за три недели аптайма набежало 109 секунд отставания, и это
# ломает куда больше, чем кажется:
#   • TOTP-окно ±30 с (`server/src/lib/totp.ts`) — вход по второму фактору
#     начинает отказывать, причём с сообщением «неверный код»;
#   • таймер деплой-консоли мерил разницу часов вместо длительности деплоя;
#   • расписание бэкапов, метки в journald и `deployment_logs` уезжают от
#     реального времени — разбор инцидента по логам двух машин перестаёт сходиться.
#
# Чужой демон времени не трогаем: пакет systemd-timesyncd конфликтует с
# `time-daemon` (его предоставляют chrony/ntpsec/openntpd), и `apt-get install`
# молча СНЁС БЫ работающий chrony. Если время уже кем-то синхронизируется —
# уходим.
TIME_DAEMON=""
for unit in chrony chronyd ntpsec ntp openntpd; do
  if systemctl is-active "${unit}" >/dev/null 2>&1; then TIME_DAEMON="${unit}"; break; fi
done

if [[ -n "${TIME_DAEMON}" ]]; then
  log_skip "время синхронизирует ${TIME_DAEMON} — systemd-timesyncd не нужен"
elif [[ "${DRY_RUN}" == "true" ]]; then
  if systemctl is-active systemd-timesyncd >/dev/null 2>&1; then
    log_skip "systemd-timesyncd уже активен"
  else
    log_plan "будет установлен и включён systemd-timesyncd"
  fi
else
  if ! dpkg-query -W -f='${Status}' systemd-timesyncd 2>/dev/null | grep -q "ok installed"; then
    apt-get update -qq
    apt-get install -y -qq systemd-timesyncd >/dev/null
    log_ok "установлен systemd-timesyncd"
  fi
  if systemctl enable --now systemd-timesyncd >/dev/null 2>&1; then
    log_ok "systemd-timesyncd включён"
  else
    log_warn "не удалось включить systemd-timesyncd — проверь вручную (timedatectl)"
  fi
fi

# ═══════════════════════════════════════════════════════════════════════════
section "3d. Память и swap"
# ═══════════════════════════════════════════════════════════════════════════
# PLT-F6 (живой прогон 2026-08-30). Тариф «1 ГБ» у хостера — это `MemTotal`
# ~960 МиБ. Панель занимает ~400 МБ ДО первой сборки, а `npm run build` любого
# современного фронтенда легко просит гигабайт: сборка Astro со ~120 МБ картинок
# на такой машине прошла ТОЛЬКО потому, что владелец руками добавил swap.
# Проверки памяти в коде не было нигде — ни в установщике, ни здесь, ни в
# сканере сервера, — поэтому «почему деплой убит OOM» каждый раз выяснялось
# заново и вручную.
#
# ─── Почему файл, а не предупреждение ────────────────────────────────────────
# Предупреждение здесь бесполезно: человек читает его ДО того, как у него
# появился хоть один сайт, и оно ничего не меняет. Убитая через неделю сборка
# выглядит как поломка панели, а не как нехватка памяти, — и разбирается часами.
# Файл подкачки эту разницу снимает целиком и стоит два гигабайта диска.
#
# ─── Границы вмешательства (это ЧУЖОЙ сервер) ────────────────────────────────
#   * только когда памяти реально мало (`MemTotal` < 1.5 ГиБ);
#   * только когда своего swap НЕТ вовсе — чужую подкачку не трогаем и не
#     дополняем;
#   * только когда на диске остаётся запас: забить диск хуже, чем остаться без
#     swap (без swap падает сборка, с полным диском ложится всё, включая уже
#     живые сайты);
#   * отказаться можно флагом `--no-swap` (или `FD_NO_SWAP=1`);
#   * любая осечка — предупреждение и уборка за собой, никогда не выход:
#     в контейнере (OpenVZ/LXC) `swapon` запрещён ядром, и это не повод
#     отменять остальную базовую линию.
SWAP_FILE=/swapfile
# 1.5 ГиБ в КиБ — ниже этого хост считается малопамятным. С 06.09.2026 этот же
# порог переиспользует автоустановка съёмщика превью (секция 9,
# screenshot_autoinstall_decision) — не задваивай число, если правишь его тут.
# ВАЖНО для следующего агента: строгое `>=` здесь ФАКТИЧЕСКИ отсекает и тариф,
# который хостер продаёт как «1.5 ГБ» — `MemTotal` у него обычно ~1.45–1.48
# ГиБ (часть зарезервирована прошивкой/фреймбуфером и в /proc/meminfo не
# попадает). Это НЕ баг: порог значит «есть железных полтора гигабайта», а не
# «маркетинговое название тарифа», и оба потребителя (swap и съёмщик) должны
# консервативно считать такой хост малопамятным. Не поднимай `SWAP_LOW_MEM_KIB`
# «на глаз, чтобы тариф 1.5 ГБ проходил», — если понадобится, разводи два
# отдельных порога с раздельным обоснованием.
SWAP_LOW_MEM_KIB=1572864

# has_swap — есть ли на хосте хоть один активный swap.
# Путь читается из переменной, чтобы тест мог подсунуть свой файл: сам
# /proc/swaps на раннере всегда чужой.
has_swap() {
  local src="${FD_SWAPS_FILE:-/proc/swaps}"
  [[ -r "${src}" ]] || return 1
  # Первая строка — заголовок; значимы только строки под ним.
  awk 'NR > 1 && NF > 0 { found = 1 } END { exit !found }' "${src}"
}

# swap_target_mib <MemTotal_КиБ> <свободно_на_диске_МиБ> — сколько МиБ заводить.
# Печатает 0, если заводить не надо. Вся политика — здесь, одним местом.
swap_target_mib() {
  local mem_kib="$1" avail_mib="$2"
  if [[ "${mem_kib}" -ge "${SWAP_LOW_MEM_KIB}" ]]; then printf '0'; return 0; fi
  # Запас сверх самого файла — чтобы диск не оказался забит под ноль.
  if   [[ "${avail_mib}" -ge 6144 ]]; then printf '2048'
  elif [[ "${avail_mib}" -ge 4096 ]]; then printf '1024'
  else printf '0'
  fi
}

MEM_KIB="$(awk '/^MemTotal:/ { print $2 }' /proc/meminfo 2>/dev/null || echo 0)"
MEM_KIB="${MEM_KIB:-0}"
SWAP_AVAIL_MIB="$(df -Pm / 2>/dev/null | awk 'NR==2 { print $4 }' || echo 0)"
SWAP_AVAIL_MIB="${SWAP_AVAIL_MIB:-0}"

if [[ "${MEM_KIB}" -eq 0 ]]; then
  log_warn "не удалось прочитать /proc/meminfo — про swap решай сам"
elif has_swap; then
  log_skip "swap уже есть ($(( MEM_KIB / 1024 )) МиБ RAM) — чужую подкачку не трогаем"
elif [[ "${MAKE_SWAP}" != "true" ]]; then
  log_info "swap не заводим (--no-swap): RAM $(( MEM_KIB / 1024 )) МиБ, подкачки нет"
elif [[ -e "${SWAP_FILE}" ]]; then
  # Файл есть, а в /proc/swaps его нет: включить не удалось раньше или его
  # выключили руками. Оба случая — не наше дело, второй раз не лезем.
  log_warn "${SWAP_FILE} существует, но не включён — разберись вручную (swapon -v ${SWAP_FILE})"
else
  SWAP_MIB="$(swap_target_mib "${MEM_KIB}" "${SWAP_AVAIL_MIB}")"
  if [[ "${SWAP_MIB}" -eq 0 ]]; then
    if [[ "${MEM_KIB}" -lt "${SWAP_LOW_MEM_KIB}" ]]; then
      log_warn "RAM $(( MEM_KIB / 1024 )) МиБ и всего ${SWAP_AVAIL_MIB} МиБ на / — swap не завожу"
      log_warn "  сборки фронтенда на такой машине будут падать по OOM: освободи диск и повтори"
    else
      log_skip "RAM $(( MEM_KIB / 1024 )) МиБ — swap не нужен"
    fi
  elif [[ "${DRY_RUN}" == "true" ]]; then
    log_plan "будет заведён ${SWAP_FILE} на ${SWAP_MIB} МиБ (RAM $(( MEM_KIB / 1024 )) МиБ) + запись в /etc/fstab"
  else
    log_info "RAM $(( MEM_KIB / 1024 )) МиБ, подкачки нет — завожу ${SWAP_FILE} на ${SWAP_MIB} МиБ"
    SWAP_OK=true
    # dd, а НЕ fallocate: на btrfs и на XFS fallocate оставляет в файле дыры, и
    # swapon такой файл либо не принимает, либо принимает, а ядро потом ругается.
    # Две минуты на запись нулей — приемлемая цена за «работает на любой ФС».
    dd if=/dev/zero of="${SWAP_FILE}" bs=1M count="${SWAP_MIB}" status=none 2>/dev/null || SWAP_OK=false
    # Права ДО mkswap и до включения: swap-файл, читаемый кем угодно, — это
    # дамп памяти панели вместе с ключами и токенами.
    if [[ "${SWAP_OK}" == "true" ]]; then
      chown root:root "${SWAP_FILE}"
      chmod 600 "${SWAP_FILE}"
      mkswap "${SWAP_FILE}" >/dev/null 2>&1 || SWAP_OK=false
    fi
    if [[ "${SWAP_OK}" == "true" ]]; then
      swapon "${SWAP_FILE}" 2>/dev/null || SWAP_OK=false
    fi
    if [[ "${SWAP_OK}" == "true" ]]; then
      # fstab — по grep, а не безусловным дописыванием: скрипт идемпотентный,
      # и десять прогонов не должны оставить десять строк.
      if ! grep -q "^${SWAP_FILE}[[:space:]]" /etc/fstab 2>/dev/null; then
        printf '%s none swap sw 0 0\n' "${SWAP_FILE}" >> /etc/fstab
      fi
      log_ok "swap ${SWAP_MIB} МиБ включён и прописан в /etc/fstab"
    else
      # Убираем за собой: недоделанный файл на 2 ГиБ — это просто занятый диск.
      rm -f "${SWAP_FILE}"
      log_warn "не удалось включить swap (контейнер? OpenVZ/LXC не дают swapon) — файл убран"
      log_warn "  на ${MEM_KIB} КиБ RAM сборки фронтенда могут падать по OOM"
    fi
  fi
fi

# ═══════════════════════════════════════════════════════════════════════════
section "4. Файрвол (ufw)"
# ═══════════════════════════════════════════════════════════════════════════
# КРИТИЧНО и это был реальный баг: `ufw --force enable` НЕ сбрасывает политику
# по умолчанию. На переиспользованном хосте, где кто-то однажды поставил
# `default allow incoming`, старый bootstrap печатал «ufw: 22, 80, 443 only»,
# а открыто оставалось ВСЁ. Поэтому default-политика ставится ПЕРВОЙ, до любого
# `ufw allow`, и dry-run обязан говорить об этом прямо.

# 4a. Pre-flight: не-ASCII в конфигах ufw ломает ufw ЦЕЛИКОМ.
# ufw.util.write_to_file() кодирует строки как bytes(line, 'ascii'), поэтому один
# не-ASCII байт в любом из этих файлов роняет каждую команду ufw с
# UnicodeEncodeError — включая `ufw default deny incoming`, то есть файрвол
# становится неизменяемым. Ровно это случилось на живом хосте: предыдущая версия
# этого скрипта записала русские комментарии в after.rules.
#
# Свой блок между маркерами удаляем — секция 7 перезапишет его в ASCII. Чужой
# текст не трогаем: молча портить чужие правила файрвола хуже, чем отказаться.
ufw_ascii_ok=true
if command -v ufw >/dev/null 2>&1; then
  for f in /etc/default/ufw /etc/ufw/before.rules /etc/ufw/after.rules \
           /etc/ufw/before6.rules /etc/ufw/after6.rules /etc/ufw/user.rules \
           /etc/ufw/user6.rules /etc/ufw/ufw.conf; do
    [[ -f "${f}" ]] || continue
    LC_ALL=C grep -qP '[^\x00-\x7F]' "${f}" 2>/dev/null || continue

    if [[ "${f}" == /etc/ufw/after.rules ]] \
       && grep -q '^# BEGIN FROSTDEPLOY DOCKER-USER$' "${f}" \
       && ! LC_ALL=C sed '/^# BEGIN FROSTDEPLOY DOCKER-USER$/,/^# END FROSTDEPLOY DOCKER-USER$/d' "${f}" \
            | grep -qP '[^\x00-\x7F]'; then
      if [[ "${DRY_RUN}" == "true" ]]; then
        log_plan "из ${f} будет удалён наш блок DOCKER-USER с не-ASCII (секция 7 перезапишет его в ASCII)"
      else
        sed -i '/^# BEGIN FROSTDEPLOY DOCKER-USER$/,/^# END FROSTDEPLOY DOCKER-USER$/d' "${f}"
        log_ok "${f}: удалён наш блок с не-ASCII — ufw снова работоспособен"
      fi
    else
      ufw_ascii_ok=false
      log_warn "${f} содержит не-ASCII вне наших маркеров — ufw будет падать с UnicodeEncodeError."
      log_warn "Замените эти символы на латиницу, иначе файрвол нельзя изменить:"
      LC_ALL=C grep -nP '[^\x00-\x7F]' "${f}" | head -5 | sed 's/^/       /'
    fi
  done
fi

if ! command -v ufw >/dev/null 2>&1; then
  log_warn "ufw не установлен — шаг файрвола пропущен (поставь ufw и перезапусти)"
elif [[ "${ufw_ascii_ok}" != "true" ]]; then
  log_warn "шаг файрвола пропущен: сначала уберите не-ASCII из конфигов ufw (см. выше)"
else
  ufw_default="$(ufw status verbose 2>/dev/null | grep -m1 '^Default:' || true)"
  if [[ -z "${ufw_default}" ]]; then
    ufw_default="Default (из /etc/default/ufw): $(grep -m1 '^DEFAULT_INPUT_POLICY' /etc/default/ufw 2>/dev/null || echo '?')"
  fi
  if [[ "${ufw_default}" == *"deny (incoming)"* ]]; then
    log_skip "политика по умолчанию уже DENY incoming"
  else
    log_warn "ВНИМАНИЕ: политика по умолчанию станет DENY incoming (сейчас: ${ufw_default})"
    if [[ "${DRY_RUN}" == "true" ]]; then
      echo "     Сейчас снаружи слушают (всё, кроме 22/80/443, закроется):"
      ss -tlnH 2>/dev/null | awk '{print $4}' | grep -vE '^(127\.|\[::1\])' \
        | grep -oE '[0-9]+$' | sort -un | while read -r p; do
            case "${p}" in
              22|80|443) echo "       :${p} — останется открыт" ;;
              *)         echo "       :${p} — ЗАКРОЕТСЯ (вернуть: ufw allow ${p}/tcp)" ;;
            esac
          done
    fi
  fi

  if [[ "${DRY_RUN}" == "true" ]]; then
    log_plan "ufw default deny incoming / allow outgoing, затем allow 22,80,443/tcp + 443/udp (HTTP/3), затем enable"
  else
    ufw default deny incoming >/dev/null
    ufw default allow outgoing >/dev/null
    # Только эти три. Порты приложений (панель 9000, портал 9100, метрики 9100,
    # HA 8123) НИКОГДА не открываются: аудит C-2 — открытый 9000 отдавал панель
    # по HTTP в интернет и обнулял рейт-лимит логина через X-Forwarded-For.
    for p in "${SSH_PORT}" 80 443; do
      ufw allow "${p}/tcp" >/dev/null
    done
    # UDP/443 — это HTTP/3 (QUIC), и без него мы платили за него, ничего не
    # получая: Caddy 2.6+ включает HTTP/3 по умолчанию и на КАЖДЫЙ ответ шлёт
    # заголовок `Alt-Svc: h3=":443"`, приглашая браузер на QUIC. Браузер честно
    # пробовал, упирался в закрытый ufw, ждал таймаута и откатывался на TCP —
    # лишняя задержка на первом соединении вместо обещанного ускорения.
    # Правило idempotent: повторный запуск скрипта — и есть путь миграции для
    # уже поднятых серверов. Проверка: `curl --http3 -sI https://<домен>`.
    ufw allow 443/udp >/dev/null
    ufw --force enable >/dev/null
    log_ok "ufw: default DENY incoming / ALLOW outgoing, открыты только ${SSH_PORT}, 80, 443 (+443/udp для HTTP/3)"
  fi
fi

# ═══════════════════════════════════════════════════════════════════════════
section "5. sshd"
# ═══════════════════════════════════════════════════════════════════════════
SSHD_DROPIN_DIR="/etc/ssh/sshd_config.d"
SSHD_DROPIN="${SSHD_DROPIN_DIR}/90-frostdeploy.conf"
SSH_BACKUP="/root/.ssh-harden-backup-$(date +%Y%m%d-%H%M%S)"

# 5a. Бэкап всей конфигурации sshd до любых правок.
if [[ "${DRY_RUN}" != "true" ]]; then
  install -d -m 700 "${SSH_BACKUP}"
  cp -a /etc/ssh/sshd_config "${SSH_BACKUP}/sshd_config"
  if [[ -d "${SSHD_DROPIN_DIR}" ]]; then
    cp -a "${SSHD_DROPIN_DIR}" "${SSH_BACKUP}/sshd_config.d"
  else
    install -d -m 755 "${SSHD_DROPIN_DIR}"
    install -d -m 700 "${SSH_BACKUP}/sshd_config.d"
  fi
  log_ok "бэкап конфигурации sshd: ${SSH_BACKUP}"
else
  log_plan "будет сделан бэкап /etc/ssh → /root/.ssh-harden-backup-<ts>"
fi

# 5b. Include обязателен: без него drop-in вообще не читается.
if ! grep -qE '^\s*Include\s+/etc/ssh/sshd_config\.d/\*\.conf' /etc/ssh/sshd_config 2>/dev/null; then
  if [[ "${DRY_RUN}" == "true" ]]; then
    log_plan "в начало /etc/ssh/sshd_config будет добавлен Include sshd_config.d/*.conf"
  else
    printf 'Include /etc/ssh/sshd_config.d/*.conf\n' > "${WORKDIR}/sshd_new"
    cat /etc/ssh/sshd_config >> "${WORKDIR}/sshd_new"
    cat "${WORKDIR}/sshd_new" > /etc/ssh/sshd_config
    log_ok "добавлен Include sshd_config.d/*.conf (без него drop-in игнорировался)"
    CHANGED_SSHD=true
  fi
else
  log_skip "Include sshd_config.d/*.conf уже есть"
fi

# 5c. Директивы, которые мы задаём. sshd действует по правилу «побеждает ПЕРВОЕ
#     вхождение», поэтому все конфликтующие строки в файлах, сортирующихся
#     РАНЬШЕ 90-frostdeploy.conf, нужно закомментировать. Именно из-за
#     50-cloud-init.conf на живом хосте пароли оставались включены, несмотря на
#     хардненинг в скриптах проекта (аудит C-1).
SSHD_KEYS=(PermitRootLogin PasswordAuthentication KbdInteractiveAuthentication
           ChallengeResponseAuthentication AuthenticationMethods PubkeyAuthentication
           PermitEmptyPasswords MaxAuthTries LoginGraceTime MaxSessions MaxStartups
           X11Forwarding AllowAgentForwarding PermitTunnel ClientAliveInterval
           ClientAliveCountMax LogLevel)
# UsePAM в этот список СОЗНАТЕЛЬНО не входит: Debian ставит UsePAM yes, а
# закомментировать его значит отключить PAM-сессии (limits, motd, срок действия
# аккаунта) без всякой пользы для аутентификации — она и так только по ключу.

neutralise_conflicts() {
  local file="$1" label="$2" pattern found=false key
  for key in "${SSHD_KEYS[@]}"; do
    if grep -qiE "^[[:space:]]*${key}[[:space:]]" "${file}" 2>/dev/null; then
      found=true
      break
    fi
  done
  [[ "${found}" == "true" ]] || { log_skip "${label} — конфликтующих директив нет"; return 1; }
  if [[ "${DRY_RUN}" == "true" ]]; then
    log_plan "в ${label} будут закомментированы конфликтующие директивы sshd"
    return 0
  fi
  for key in "${SSHD_KEYS[@]}"; do
    pattern="s|^[[:space:]]*(${key}[[:space:]].*)$|# disabled by FrostDeploy harden-host.sh: \\1|I"
    sed -i -E "${pattern}" "${file}"
  done
  log_ok "${label}: конфликтующие директивы закомментированы"
  return 0
}

# Главный файл: комментируем всё, что мы переопределяем (в частности обе строки
# PermitRootLogin yes, которые были на живом хосте).
if neutralise_conflicts /etc/ssh/sshd_config "/etc/ssh/sshd_config"; then
  CHANGED_SSHD=true
fi

if [[ -d "${SSHD_DROPIN_DIR}" ]]; then
  shopt -s nullglob
  for f in "${SSHD_DROPIN_DIR}"/*.conf; do
    b="$(basename "${f}")"
    [[ "${b}" == "90-frostdeploy.conf" ]] && continue
    # Файлы, сортирующиеся ПОЗЖЕ нашего, безвредны: первое вхождение уже наше.
    [[ "${b}" > "90-frostdeploy.conf" ]] && { log_skip "${b} сортируется позже нашего — не трогаем"; continue; }
    if neutralise_conflicts "${f}" "${SSHD_DROPIN_DIR}/${b}"; then
      CHANGED_SSHD=true
    fi
  done
  shopt -u nullglob
fi

# 5c-bis. Гейт от запирания (PLT-F1, живой прогон 2026-08-30).
#
# Снять вход по паролю на хосте, где нет НИ ОДНОГО authorized_keys, — значит
# отрезать единственный путь входа. Ровно это и случилось: чистый сервер,
# вход по паролю, документированная установка `curl … | bash` — и следующее
# подключение уже `Permission denied (publickey)`. Авто-откат (5d ниже) не
# спасает: без TTY он сознательно не вооружается, а `curl | bash` из
# автоматизации (CI, Ansible, nohup, | tee) — это как раз «без TTY».
#
# Поэтому: нет ключей — пароли не трогаем. Всё остальное (MaxAuthTries,
# LoginGraceTime, отключённый форвардинг, fail2ban, ufw) применяется как
# обычно, то есть хост всё равно становится крепче, просто без последнего
# шага, который требует ключа. Оператор кладёт ключ и повторяет прогон.
# Осознанно снять пароли без ключей можно флагом --allow-password-lockout.
authorized_key_lines() {
  local scan_root="${FD_KEYSCAN_ROOT:-}" f total=0 n
  shopt -s nullglob
  for f in "${scan_root}/root/.ssh/authorized_keys" \
           "${scan_root}"/home/*/.ssh/authorized_keys; do
    [[ -r "${f}" ]] || continue
    # Пустые строки и комментарии ключами не являются.
    n="$(grep -cvE '^[[:space:]]*(#|$)' "${f}" 2>/dev/null || true)"
    total=$((total + ${n:-0}))
  done
  shopt -u nullglob
  printf '%s' "${total}"
}

if [[ "$(authorized_key_lines)" -eq 0 ]]; then
  if [[ "${ALLOW_PASSWORD_LOCKOUT}" == "true" ]]; then
    log_warn "ключей нет, но задан --allow-password-lockout — пароли будут сняты"
  else
    KEEP_PASSWORD_LOGIN=true
    log_warn "на хосте нет ни одного authorized_keys — вход по паролю ОСТАВЛЕН"
    log_warn "  иначе этот прогон отрезал бы единственный путь входа."
    log_warn "  Положи публичный ключ и повтори:"
    log_warn "    ssh-copy-id root@<этот-хост>   # со своей машины"
    log_warn "    bash ${0} ${*:-}"
    log_warn "  Осознанно снять пароли без ключей: --allow-password-lockout"
  fi
fi

# 5d. Наш drop-in. Блок аутентификации собирается отдельно: на хосте без
# ключей (5c-bis) пароли остаются включёнными, всё остальное — как обычно.
if [[ "${KEEP_PASSWORD_LOGIN}" == "true" ]]; then
  SSHD_AUTH_BLOCK="# Вход по паролю ОСТАВЛЕН включённым: на хосте не нашлось ни одного
# authorized_keys, и снятие паролей отрезало бы единственный путь входа
# (harden-host.sh, секция 5c-bis). Положи ключ и перезапусти скрипт.
PermitRootLogin yes
PasswordAuthentication yes
KbdInteractiveAuthentication no"
else
  SSHD_AUTH_BLOCK="PermitRootLogin prohibit-password
PasswordAuthentication no
KbdInteractiveAuthentication no
AuthenticationMethods publickey"
fi

install_file "${SSHD_DROPIN}" 0644 <<EOF
# Managed by FrostDeploy harden-host.sh — правь скрипт, не этот файл.
# sshd честно применяет ПЕРВОЕ вхождение директивы, поэтому имя файла (90-)
# и нейтрализация ранних drop-in'ов так же важны, как сами значения.
${SSHD_AUTH_BLOCK}
PubkeyAuthentication yes
PermitEmptyPasswords no
MaxAuthTries 3
LoginGraceTime 20
MaxSessions 4
MaxStartups 10:30:60
X11Forwarding no
AllowAgentForwarding no
PermitTunnel no
ClientAliveInterval 60
ClientAliveCountMax 10
LogLevel VERBOSE
# AllowTcpForwarding намеренно НЕ выключен: панель слушает 127.0.0.1 и
# единственный путь к ней при первой настройке — SSH-туннель оператора
# (ssh -L 9000:127.0.0.1:9000). Для деплой-ключей форвардинг всё равно закрыт
# по-ключево: authorized_keys содержит restrict,pty.
#
# passwd -l root здесь СОЗНАТЕЛЬНО не делается. Заблокированный пароль root
# убивает вход через VNC-консоль хостера — последний путь восстановления, если
# ключи потеряны. Сетевой брутфорс уже убит PasswordAuthentication no
# (51 964 попытки за 29 дней в аудите — все теперь бессмысленны).
EOF
if [[ "${FD_FILE_CHANGED}" == "true" ]]; then CHANGED_SSHD=true; fi

# 5e. Валидация — и только потом reload. Порядок не обсуждается.
if [[ "${DRY_RUN}" == "true" ]]; then
  log_plan "будет выполнено: sshd -t → проверка sshd -T → reload (только при успехе)"
elif [[ "${CHANGED_SSHD}" == "true" ]]; then
  if ! sshd -t 2>"${WORKDIR}/sshd_t.err"; then
    log_warn "sshd -t НЕ прошёл — reload НЕ делаем, конфиг откатывается из ${SSH_BACKUP}"
    cat "${WORKDIR}/sshd_t.err" >&2
    rm -rf "${SSHD_DROPIN_DIR}"
    if ! cp -a "${SSH_BACKUP}/sshd_config.d" "${SSHD_DROPIN_DIR}" 2>/dev/null; then
      install -d -m 755 "${SSHD_DROPIN_DIR}"
    fi
    cp -a "${SSH_BACKUP}/sshd_config" /etc/ssh/sshd_config
    log_err "sshd config validation failed (изменения откачены)"
  fi
  eff="$(sshd_effective)"
  if [[ -z "${eff}" ]]; then
    log_warn "не удалось прочитать эффективный конфиг (sshd -T) — доверяем sshd -t и продолжаем"
  # Гейт 5c-bis оставил вход по паролю включённым СОЗНАТЕЛЬНО (ключей на хосте
  # нет), поэтому требовать здесь `PasswordAuthentication no` нельзя: проверка,
  # написанная под одну ветку, роняла ВТОРУЮ. `log_err` выходит кодом 1 ДО
  # reload, до установки root-хелперов и sudoers — то есть на хосте без ключей
  # гейт «не запирать» отменял хардненинг целиком, а не только последний шаг
  # (PLT-F1, вторая половина, 2026-09-03). Верификация в секции 9 флаг учитывала,
  # эта — нет.
  elif [[ "${KEEP_PASSWORD_LOGIN}" == "true" ]]; then
    # Сверяемся с тем, что просили САМИ. Расхождение (пароли всё-таки сняты
    # чужим drop-in'ом) реального ухудшения не несёт — reload оставит вход
    # ровно таким, каким он был до нас, — но человек обязан это увидеть:
    # говорим вслух и продолжаем, потому что остальная базовая линия полезна.
    if ! grep -qi '^passwordauthentication yes' <<<"${eff}"; then
      log_warn "вход по паролю оставлен намеренно, но sshd -T его не показывает"
      log_warn "  — видимо, перекрывает другой конфиг; reload делаем, вход не меняется"
      grep -iE '^(passwordauthentication|permitrootlogin|kbdinteractive)' <<<"${eff}" >&2 || true
    fi
  # `without-password` — устаревший, но полностью равнозначный синоним
  # `prohibit-password`, и именно его печатает `sshd -T` на части сборок OpenSSH.
  # Сравнение с одной строкой валило проверку на КОРРЕКТНО настроенном хосте:
  # конфиг был правильный, а скрипт отказывался делать reload и выходил с ошибкой,
  # не доходя до установки хелперов и sudoers.
  elif ! grep -qi '^passwordauthentication no' <<<"${eff}" \
     || ! grep -qiE '^permitrootlogin (prohibit-password|without-password)' <<<"${eff}"; then
    log_warn "эффективный конфиг sshd не соответствует ожидаемому — reload НЕ делаем"
    grep -iE '^(passwordauthentication|permitrootlogin|kbdinteractive)' <<<"${eff}" >&2 || true
    log_err "остались перекрывающие директивы sshd (проверь ${SSHD_DROPIN_DIR}/ и sshd_config)"
  fi

  # Защита от запирания: тот же приём, что применялся руками на 148.253.209.181.
  # Авто-откат через 5 минут; оператор проверяет вход по ключу во втором окне и
  # отменяет таймер. Без TTY (CI, curl | bash из автоматизации) таймер не
  # вооружается: там никто его не отменит, и он бы просто снял хардненинг.
  arm=false
  case "${REVERT_TIMER}" in
    yes)  arm=true ;;
    no)   arm=false ;;
    auto) if [[ -t 1 ]]; then arm=true; else arm=false; fi ;;
  esac

  if [[ "${arm}" == "true" ]]; then
    revert="/root/.ssh-harden-revert.sh"
    cat > "${revert}" <<EOF
#!/usr/bin/env bash
# Авто-откат sshd, вооружён harden-host.sh. Снимается вместе с таймером.
set -u
if [[ -d "${SSH_BACKUP}/sshd_config.d" ]]; then
  rm -rf ${SSHD_DROPIN_DIR}
  cp -a "${SSH_BACKUP}/sshd_config.d" ${SSHD_DROPIN_DIR}
fi
cp -a "${SSH_BACKUP}/sshd_config" /etc/ssh/sshd_config
if sshd -t; then
  systemctl reload ssh 2>/dev/null || systemctl reload sshd
  logger -t frostdeploy "ssh-harden-revert: конфиг sshd восстановлен из ${SSH_BACKUP}"
fi
EOF
    chmod 700 "${revert}"
    systemctl stop ssh-harden-revert.timer >/dev/null 2>&1 || true
    if systemd-run --on-active=300 --unit=ssh-harden-revert \
         --description="FrostDeploy sshd auto-revert" "${revert}" >/dev/null 2>&1; then
      log_ok "вооружён авто-откат sshd через 5 минут (unit ssh-harden-revert)"
    else
      arm=false
      log_warn "не удалось вооружить авто-откат (systemd-run) — действуй осторожно"
    fi
  else
    log_info "авто-откат sshd не вооружён (--no-revert-timer или запуск без TTY)"
  fi

  systemctl reload ssh 2>/dev/null || systemctl reload sshd
  if [[ "${KEEP_PASSWORD_LOGIN}" == "true" ]]; then
    log_ok "sshd перезагружен: лимиты и логирование ужесточены, вход по паролю оставлен"
  else
    log_ok "sshd перезагружен: вход только по ключу, root — только по ключу"
  fi

  if [[ "${arm}" == "true" ]]; then
    echo ""
    echo -e "${BOLD}${YELLOW}╔══════════════════════════════════════════════════════════════╗${NC}"
    echo -e "${BOLD}${YELLOW}║  ПРОВЕРЬ ВХОД ПО КЛЮЧУ ПРЯМО СЕЙЧАС — 5 МИНУТ НА ЭТО          ║${NC}"
    echo -e "${BOLD}${YELLOW}╚══════════════════════════════════════════════════════════════╝${NC}"
    echo "  1) НЕ закрывая эту сессию, открой ВТОРОЕ окно и зайди по ключу:"
    echo "       ssh -o PreferredAuthentications=publickey <user>@<этот-хост>"
    echo "  2) Получилось → отмени авто-откат:"
    echo "       systemctl stop ssh-harden-revert.timer"
    echo "  3) Не получилось → ничего не делай: через 5 минут конфиг вернётся сам"
    echo "     (бэкап: ${SSH_BACKUP})."
    echo "  Пароль root НЕ заблокирован — VNC-консоль хостера остаётся путём"
    echo "  восстановления."
    echo ""
  fi
else
  log_skip "конфигурация sshd уже соответствует базовой линии — reload не нужен"
fi

# ═══════════════════════════════════════════════════════════════════════════
section "6. fail2ban"
# ═══════════════════════════════════════════════════════════════════════════
# Это ровно то, чего НЕ умеет внутрипроцессный рейт-лимитер панели: он отвечает
# 429, но никого не банит, и обходится распределёнными IP. fail2ban режет
# источник на уровне хоста. На живом сервере jail'ы забанили 4 атакующих IP
# в первые минуты.
install_file /etc/fail2ban/filter.d/caddy-auth.conf 0644 <<'EOF'
# Managed by FrostDeploy harden-host.sh
#
# Считаем ТОЛЬКО неудачные попытки входа: POST на /api/auth/* (логин, TOTP,
# резервные коды — у панели и у CMS-портала пути совпадают).
#
# Прежний фильтр ловил ЛЮБОЙ 401/403/429 — и банил самого оператора: SPA с
# истёкшей сессией (или после очистки куки) продолжает опрашивать свои API,
# каждый ответ 401, десять штук набегают за секунды. Проверено на живом хосте:
# оператор очистил куки при открытой вкладке и получил бан на 2 часа, в логе —
# тысячи 401 от /api/projects с мёртвой сессией. Настоящий перебор паролей до
# опроса данных не дойдёт: он бьётся именно в /api/auth/*.
#
# Статус ровно ОДИН — 401. Это не экономия, а условие работоспособности
# (QA F-27, 2026-08-30, воспроизведено на живом стенде):
#
#   * 429 на /api/auth/* выдаёт НАШ ЖЕ периметр: лимитер 5/мин
#     (server/src/index.ts), лочка аккаунта (ACCOUNT_LOCKED) и лочка второго
#     фактора (TOTP_LOCKED) отвечают тем же кодом. Считая их отказами, первая
#     линия обороны кормила вторую: за 20 минут на стенде 5 настоящих 401 и 6
#     собственных 429 дали 11 страйков при maxretry = 10 — бан. Владелец,
#     забывший пароль, ошибается пять раз, упирается в «Too many requests» и,
#     как всякий живой человек, жмёт ещё несколько раз — и запирает себя,
#     а вернуться может только по SSH.
#   * 403 на этом пути НИКОГДА не значит «неверный пароль»: до проверки пароля
#     запрос не дошёл. Его выдают csrf.ts (нет Origin/Referer — это расширение
#     приватности в браузере владельца, а не атака) и ip-whitelist.ts (адрес
#     вне allowlist — он и так уже отрезан). Атакующему 403 обходится одним
#     заголовком Origin, после чего он снова получает 401 и считается здесь;
#     владельцу же десять таких запросов стоят бана без единого неверного
#     пароля.
#
# Правило: банить за предъявленный и отвергнутый пароль, а не за то, что
# периметр уже сделал свою работу. Вернуть 403/429 сюда — вернуть отказ в
# обслуживании, устроенный защитой. Регресс:
# scripts/__tests__/fail2ban-filter.test.ts.
[Definition]
failregex = ^.*"remote_ip":"<HOST>".*"method":"POST".*"uri":"/api/auth/[^"]*".*"status":401.*$
ignoreregex =
# JSON-таймстемп Caddy — epoch с плавающей точкой в поле "ts".
datepattern = "ts":{EPOCH}
EOF

# Jail caddy-auth включаем только когда access-логи реально есть: на свежем
# сервере Caddy их ещё не пишет, а jail с пустым glob не поднимается и утащил
# бы за собой весь fail2ban.
#
# Два паттерна, не один (ревью fix-wave 1, I1): task П5 (ROADMAP §3.5)
# перевернул имя файла с `<slug>-access.log` на `access-<slug>.log` (тот же
# каталог `/var/log/caddy/`, путь не менялся — см. комментарий в
# caddy-config.ts). Старый glob `*access.log` матчил старое имя (оно
# ЗАКАНЧИВАЛОСЬ на "access.log"), но не матчит новое (оно НАЧИНАЕТСЯ с
# "access-"). Без второго паттерна апдейт панели молча выключил бы джейл на
# каждом хосте, где он уже работал: Caddy продолжает писать в старые файлы
# до следующего apply конфига (который переводит его на новое имя не сразу,
# а при следующем деплое/смене домена — caddy-domains.md инвариант 1), так
# что оба имени встречаются одновременно в переходный период.
#
# Sticky-enabled: если джейл уже был включён предыдущим прогоном, не гасим
# его только из-за того, что СЕЙЧАС glob ничего не нашёл (гонка секций —
# Caddy мог не успеть создать файл ровно в момент этого прогона). Выключаем
# по умолчанию только свежий хост, который ни разу не видел access-логов.
CADDY_AUTH_JAIL_FILE=/etc/fail2ban/jail.d/90-frostdeploy.local
CADDY_AUTH_WAS_ENABLED=false
if [[ -f "${CADDY_AUTH_JAIL_FILE}" ]] && awk '
    /^\[caddy-auth\]/ { in_section=1; next }
    /^\[/ { in_section=0 }
    in_section && /^enabled[[:space:]]*=[[:space:]]*true/ { found=1 }
    END { exit !found }
  ' "${CADDY_AUTH_JAIL_FILE}"; then
  CADDY_AUTH_WAS_ENABLED=true
fi

CADDY_LOGS=false
if [[ "${CADDY_AUTH_WAS_ENABLED}" == "true" ]]; then
  CADDY_LOGS=true
  log_skip "jail caddy-auth уже был включён — состояние сохранено"
elif compgen -G "/var/log/caddy/access-*.log" >/dev/null 2>&1 \
  || compgen -G "/var/log/caddy/*-access.log" >/dev/null 2>&1; then
  CADDY_LOGS=true
  log_info "найдены access-логи Caddy — jail caddy-auth будет включён"
else
  log_info "access-логов Caddy пока нет — jail caddy-auth выключен до следующего запуска"
fi

# compose_ignoreip — строка `ignoreip` целиком.
#
# Свои сети — всегда. Адреса владельца — ТОЛЬКО если он их назвал явно
# (--owner-ip / FD_OWNER_IP): по умолчанию их тут нет, и это решение, а не
# недоделка. Разбор — в справке флага, в шапке файла.
compose_ignoreip() {
  local out="127.0.0.1/8 ::1 ${TRUSTED_NET}"
  if [[ ${#OWNER_IPS[@]} -gt 0 ]]; then out+=" ${OWNER_IPS[*]}"; fi
  printf '%s' "${out}"
}

install_file /etc/fail2ban/jail.d/90-frostdeploy.local 0644 <<EOF
# Managed by FrostDeploy harden-host.sh
[DEFAULT]
# Свои сети никогда не банятся: локалхост и внутренняя сеть платформы. Дальше —
# адреса владельца, если он передал --owner-ip; по умолчанию их тут нет.
ignoreip = $(compose_ignoreip)
bantime  = 2h
findtime = 10m

[sshd]
enabled  = true
# aggressive добавляет к «Failed password» ещё и preauth-разрывы и невалидных
# пользователей — на этом хосте это 15 396 «Invalid user» в неделю.
mode     = aggressive
maxretry = 4
bantime  = 2h
# backend = systemd, а НЕ /var/log/auth.log: journald-конфиг выше ставит
# ForwardToSyslog=no, поэтому auth.log перестаёт наполняться и файловый
# backend молча ничего бы не видел.
backend  = systemd

[caddy-auth]
enabled  = $([[ "${CADDY_LOGS}" == "true" ]] && echo true || echo false)
port     = http,https
filter   = caddy-auth
# Оба формата имени файла — новый (access-<slug>.log) и legacy (<slug>-access.log,
# переходный период сразу после апдейта до задачи П5) — см. комментарий выше.
logpath  = /var/log/caddy/access-*.log
           /var/log/caddy/*-access.log
backend  = auto
maxretry = 10
# 30 минут, а НЕ 2 часа как у sshd (QA F-27). Два часа — практика для sshd, где
# перебор дёшев, бесконечен и ничем больше не сдержан. Перед этой же формой уже
# стоят PoW-капча, лимитер 5/мин и лочка аккаунта: fail2ban тут четвёртый слой,
# его задача — сбить темп, а не отрезать владельца от собственной панели. Цена
# ошибки несимметрична: лишние полчаса атакующему не стоят ничего, а владельцу
# без второй машины два часа стоят похода за SSH-клиентом.
bantime  = 30m
EOF

if [[ "${DRY_RUN}" == "true" ]]; then
  log_plan "fail2ban будет включён (systemctl enable --now) и перечитает конфиг"
else
  # Осечка fail2ban не должна ронять провижининг целиком — предупреждение,
  # а не фатальная ошибка.
  if systemctl enable --now fail2ban >/dev/null 2>&1; then
    fail2ban-client reload >/dev/null 2>&1 || systemctl restart fail2ban >/dev/null 2>&1 || true
    sleep 1
    if fail2ban-client status sshd >/dev/null 2>&1; then
      log_ok "fail2ban: jail sshd активен (aggressive, maxretry 4, bantime 2h)"
    else
      log_warn "fail2ban запущен, но jail sshd не поднялся — проверь: fail2ban-client status"
    fi
  else
    log_warn "fail2ban не запустился — провижининг продолжается, разберись потом"
  fi
fi

# ═══════════════════════════════════════════════════════════════════════════
section "7. Docker и ufw"
# ═══════════════════════════════════════════════════════════════════════════
# Проверено эмпирически на живом хосте: `ufw delete allow 8123` НЕ закрыл порт,
# снаружи он продолжал отдавать 200. Причина — Docker вешает свои DNAT-правила
# в nat/PREROUTING, то есть ДО цепочки INPUT, где работает ufw. Пока цепочка
# DOCKER-USER пуста, `default deny incoming` не авторитетен для опубликованных
# портов контейнеров вообще.
if ! command -v docker >/dev/null 2>&1; then
  log_skip "docker не установлен — шаг не нужен"
elif [[ ! -f /etc/ufw/after.rules ]]; then
  log_warn "нет /etc/ufw/after.rules — правило DOCKER-USER не установлено"
else
  EXT_IF="$(ip route show default 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="dev"){print $(i+1); exit}}')"
  if [[ -z "${EXT_IF}" ]]; then
    log_warn "не удалось определить внешний интерфейс — DOCKER-USER пропущен"
  # ASCII ONLY in this block, comments included — this is not a style choice.
  # ufw rewrites its rules files through ufw.util.write_to_file(), which does
  # bytes(line, 'ascii'), so ONE non-ASCII byte anywhere in after.rules makes
  # every subsequent ufw command die with UnicodeEncodeError. An earlier version
  # of this script wrote Russian comments here and did exactly that on the live
  # host: `ufw default deny incoming` crashed, and the firewall could no longer
  # be modified at all until the comments were transliterated.
  elif replace_marked_block /etc/ufw/after.rules "FROSTDEPLOY DOCKER-USER" <<EOF
# Managed by FrostDeploy harden-host.sh - edit the script, not this file.
# Containers must not publish past UFW. Docker installs its DNAT rules in
# nat/PREROUTING, i.e. BEFORE the INPUT chain where ufw works, so while
# DOCKER-USER is empty 'default deny incoming' does not apply to published
# container ports at all.
*filter
:DOCKER-USER - [0:0]
# Replies to outbound connections.
-A DOCKER-USER -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN
# Internal networks: loopback, the platform tunnel, docker's own subnets.
-A DOCKER-USER -s 127.0.0.0/8 -j RETURN
-A DOCKER-USER -s ${TRUSTED_NET} -j RETURN
-A DOCKER-USER -s 172.16.0.0/12 -j RETURN
# Everything else arriving from the external interface.
-A DOCKER-USER -i ${EXT_IF} -j DROP
COMMIT
EOF
  then
    if [[ "${DRY_RUN}" == "true" ]]; then
      log_plan "в /etc/ufw/after.rules будет добавлена цепочка DOCKER-USER (внешний интерфейс ${EXT_IF})"
    else
      log_ok "DOCKER-USER: внешний трафик к контейнерам через ${EXT_IF} — DROP"
      ufw status 2>/dev/null | grep -q '^Status: active' && ufw reload >/dev/null || true
    fi
  else
    log_skip "DOCKER-USER уже настроен"
  fi
fi

# ═══════════════════════════════════════════════════════════════════════════
section "7b. Caddy admin API — unix-сокет вместо TCP-порта"
# ═══════════════════════════════════════════════════════════════════════════
# Подтверждено на живом хосте: на localhost:2019 admin API был доступен ЛЮБОМУ
# локальному процессу, а на этой машине выполняется код клиентов — каждое
# развёрнутое приложение и есть локальный процесс. Служебная учётка fd-* спокойно
# вычитала весь production-конфиг Caddy через этот порт, а значит могла и записать
# новый: маршрутизация, TLS и file_server-корни ВСЕХ сайтов хоста. Достаточно
# одной скомпрометированной зависимости у одного клиента.
#
# Сокет превращает это в вопрос прав на файл. Режим 0660 задаётся суффиксом в
# адресе (проверено на Caddy 2.11.4: без него Caddy создаёт сокет 0200, и даже
# панель до него не достаёт), а сервисный пользователь панели попадает в группу
# caddy. Приложений в этой группе нет — их отвергает уже connect().
#
# Группа выбрана вместо root-хелпера с sudo сознательно: это МЕНЬШЕ привилегий.
# Всё чувствительное под /var/lib/caddy имеет права 0600/0700 (включая приватные
# ключи TLS — проверено), поэтому группа не даёт ничего кроме этого сокета.
#
# ВАЖНО: drop-in ПЕРЕЗАПИСЫВАЕТСЯ, только если он уже наш (содержит --resume).
# На чужом Caddy, обслуживающем сайты другого хозяина, мы не трогаем ничего.
CADDY_DROPIN="/etc/systemd/system/caddy.service.d/override.conf"
if ! command -v caddy >/dev/null 2>&1; then
  log_skip "caddy не установлен — шаг не нужен"
elif [[ ! -f "${CADDY_DROPIN}" ]]; then
  log_skip "нет ${CADDY_DROPIN} — Caddy настраивал не мы, не вмешиваемся"
elif ! grep -q -- '--resume' "${CADDY_DROPIN}"; then
  log_warn "${CADDY_DROPIN} существует, но без --resume — это не наш Caddy, пропускаю"
else
  CADDY_CHANGED=false
  install_file "${CADDY_DROPIN}" 0644 <<'EOF'
[Service]
# Managed by FrostDeploy harden-host.sh — правь скрипт, не этот файл.
#
# --environ НЕ передаём: он сбрасывает всё окружение процесса в журнал при старте.
ExecStart=
ExecStart=/usr/bin/caddy run --resume
# /run/caddy для admin-сокета: создаётся systemd при старте, чистится при стопе.
RuntimeDirectory=caddy
RuntimeDirectoryMode=0755
# Штатный ExecReload берёт /etc/caddy/Caddyfile, которого в этой модели нет —
# `systemctl reload caddy` падал, а за него хватаются первым делом в инциденте.
# must-revalidate заставляет Caddy перечитать файлы, на которые ссылается конфиг
# (список доверенных клиентских сертификатов), а не только сравнить JSON.
ExecReload=
ExecReload=/bin/sh -c 'if [ -S /run/caddy/admin.sock ]; then A="--unix-socket /run/caddy/admin.sock http://localhost"; else A="http://localhost:2019"; fi; curl -sf $A/config/ | curl -sf -X POST -H "Content-Type: application/json" -H "Cache-Control: must-revalidate" --data-binary @- $A/load'
EOF
  if [[ "${FD_FILE_CHANGED}" == "true" ]]; then CADDY_CHANGED=true; fi

  # Членство в группе подхватывается только при рестарте сервиса панели, который
  # делает install.sh / `frostdeploy update` сразу после этого скрипта.
  if getent group caddy >/dev/null 2>&1 && id "${FD_USER}" >/dev/null 2>&1; then
    if id -nG "${FD_USER}" | tr ' ' '\n' | grep -qx caddy; then
      log_skip "${FD_USER} уже в группе caddy"
    else
      do_run "${FD_USER} добавлен в группу caddy (доступ к admin-сокету)" \
        usermod -aG caddy "${FD_USER}"
    fi
  else
    log_warn "нет группы caddy или пользователя ${FD_USER} — доступ к admin-сокету не выдан"
  fi

  # Task П5 (ROADMAP §3.5): access-логи сайтов пишутся в /var/log/caddy/ —
  # тот же каталог, что apt-пакет Caddy создаёт и владеет (caddy:caddy) ещё
  # ДО первого запуска этого скрипта, никакого нового каталога заводить не
  # нужно (ревью fix-wave 1, C1/C2: /var/lib/frostdeploy/logs требовал бы
  # отдельного шага создания, гоняющегося с первым apply конфига, и рвал бы
  # владение деревом с install.sh). Читаемость файла для группы caddy —
  # через `"mode": "0640"` в самом writer-блоке (caddy-config.ts), а не через
  # права каталога; членство ${FD_USER} в группе caddy — гранты прямо выше.

  if [[ "${CADDY_CHANGED}" == "true" ]]; then
    do_run "systemd перечитал юниты и Caddy перезапущен (появился /run/caddy)" \
      bash -c 'systemctl daemon-reload && systemctl restart caddy'
  fi
fi

# ═══════════════════════════════════════════════════════════════════════════
section "8. Права, валидирующие хелперы и sudoers"
# ═══════════════════════════════════════════════════════════════════════════

# 8a. Каталоги данных: 750 (аудит H-1 — data.db был 644 в 755, а в нём
#     ssh_keys, env_variables и sessions; токен сессии не требует расшифровки).
#     Исключение — 751 там, где стоит съёмщик превью. Разбор ниже, у want.
for d in "${DATA_DIRS[@]}"; do
  [[ -d "${d}" ]] || { log_skip "${d} отсутствует — нечего править"; continue; }
  # 751 вместо 750 — ровно для одного каталога и ровно когда на хосте есть
  # съёмщик (§3.12). Юзеру `fd-screenshot` нужен ПРОХОД до
  # `screenshots/in|out`, а в группу панели его нельзя: там `data.db` с
  # приватными SSH-ключами всего парка.
  #
  # Почему это не откат аудита H-1. Тот был про `data.db` 644 внутри каталога
  # 755, то есть про ЧТЕНИЕ содержимого. Здесь `o+x` даёт только traverse:
  # ни листинга каталога (нет `r`), ни доступа к файлам сверх их собственных
  # прав — `data.db` остаётся 640 `frostdeploy:frostdeploy` и для съёмщика
  # нечитаем. Тот же приём и по той же причине уже применён к дереву проектов
  # ради Caddy.
  #
  # Почему правка здесь, а не только в prepare-host.sh. Самолечение бита там
  # УЖЕ БЫЛО и не работало: prepare-host зовёт harden-host ПОСЛЕ своего
  # `chmod o+x`, и базовая линия немедленно возвращала 750. Поймано живым
  # обновлением стенда 0.14.0 → 0.14.1: в отчёте стояло «→ 750 (было 751)».
  # Чинить надо там, где решение принимается, иначе это гонка двух скриптов.
  local_want=750
  if [[ "${d}" == "/var/lib/${FD_USER}" && -d "${d}/screenshots" ]]; then
    local_want=751
  fi
  cur="$(stat -c '%a' "${d}")"
  if [[ "${cur}" != "${local_want}" ]]; then
    do_run "${d} → ${local_want} (было ${cur})" install -d -m "${local_want}" "${d}"
  else
    log_skip "${d} — уже ${local_want}"
  fi
  shopt -s nullglob
  for f in "${d}"/*.db "${d}"/*.db-wal "${d}"/*.db-shm; do
    cur="$(stat -c '%a' "${f}")"
    [[ "${cur}" == "640" ]] && continue
    do_run "$(basename "${f}") → 640 (было ${cur})" chmod 640 "${f}"
  done
  shopt -u nullglob
done

for f in "${ENV_FILES[@]}"; do
  [[ -f "${f}" ]] || continue
  cur="$(stat -c '%a' "${f}")"
  if [[ "${cur}" != "600" ]]; then
    do_run "${f} → 600 (было ${cur})" chmod 600 "${f}"
  else
    log_skip "${f} — уже 600"
  fi
done

# Домашний каталог сервисного пользователя: 750, чтобы authorized_keys и
# рабочие файлы не читались всем миром (на живом хосте /home/deploy был 755).
if id "${FD_USER}" >/dev/null 2>&1; then
  home="$(getent passwd "${FD_USER}" | cut -d: -f6)"
  if [[ -n "${home}" && -d "${home}" && "${home}" != "/" ]]; then
    cur="$(stat -c '%a' "${home}")"
    if [[ "${cur}" != "750" ]]; then
      do_run "${home} → 750 (было ${cur})" chmod 750 "${home}"
    else
      log_skip "${home} — уже 750"
    fi
  fi
fi

# 8a-bis. Ретрофит прав дерева проектов на СТАРЫХ хостах (ROADMAP §6.4).
#
# На свежих установках `<base>/<проект>` и `<проект>/releases` создаются 0750:
# юнит панели несёт UMask=0027, и всё, что создаёт деплой, наследует его. Хосты,
# поднятые ДО этого, так и живут с 755 — то есть любая локальная учётка того же
# сервера перечисляет и читает чужой код. Сама панель это не чинит и не может:
# она СОЗДАЁТ каталоги, а не переписывает существующие. Значит ретрофит — сюда,
# и он приезжает на каждый хост парка с ближайшим `frostdeploy update`
# (prepare-host.sh зовёт этот скрипт всегда).
#
# ─── Почему `chmod o-rw`, а не `chmod 750` ───────────────────────────────────
# Бит `o+x` на этих каталогах РАБОЧИЙ, а не мусор из прошлого. Caddy читает
# docroot не по группе, а через `chmod o+X` по ПРЕДКАМ плюс `o+rX` на самом
# каталоге вывода (server/src/pipeline/deploy-pipeline.ts, grantWebServerAccess;
# групповой путь там разобран и осознанно отвергнут — applyProjectOwnership
# перечистил бы группу на том же деплое). Каталог проекта — первый из этих
# предков. Снять с него `o+x` значит отдать 403 на КАЖДОМ статическом сайте
# хоста, и до следующего деплоя это никто не починит.
#
# Поэтому снимаем ровно то, что течёт (чтение и перечисление), и не трогаем то,
# что несёт доступ. Итог совпадает с состоянием свежей установки: 0750 плюс
# `o+x` там, где его выдал деплой.
#
# Глубже двух уровней не идём СОЗНАТЕЛЬНО: внутри `releases/<ts>/` лежит
# docroot, которому `o+rX` выдан НАМЕРЕННО — эти байты и так раздаются по HTTP,
# — и рекурсивный chmod снёс бы его вместе с утечкой.

# drop_world_read <каталог> — снимает o+r и o+w, сохраняя o+x и спецбиты.
drop_world_read() {
  local dir="$1" cur
  [[ -d "${dir}" ]] || return 0
  cur="$(stat -c '%a' "${dir}" 2>/dev/null || echo '')"
  [[ -n "${cur}" ]] || return 0
  # 0006 = o+r | o+w. Восьмеричная арифметика, а не сравнение строк: «755» и
  # «751» отличаются не тем битом, о котором идёт речь.
  if (( (0${cur} & 0006) == 0 )); then
    log_skip "${dir} — world-read уже снят (${cur})"
    return 0
  fi
  do_run "${dir}: снят world-read (было ${cur})" chmod o-rw "${dir}"
}

# retrofit_project_tree <корень> — идемпотентно по всем проектам под корнем.
retrofit_project_tree() {
  local base="$1" proj
  if [[ ! -d "${base}" ]]; then
    log_skip "${base} отсутствует — ретрофитить нечего"
    return 0
  fi
  # Сам корень тоже: с 755 он выдаёт список ИМЁН проектов, после чего пути
  # внутрь угадываются, и `o-r` на каталоге проекта стоит вдвое меньше.
  drop_world_read "${base}"
  shopt -s nullglob
  for proj in "${base}"/*; do
    # Симлинк пропускаем: chmod пошёл бы по нему в чужое дерево.
    if [[ -L "${proj}" || ! -d "${proj}" ]]; then continue; fi
    drop_world_read "${proj}"
    drop_world_read "${proj}/releases"
  done
  shopt -u nullglob
}

retrofit_project_tree "${BASE_DIR}"

# 8b. Валидирующие хелперы. Ставим root:root 0755 в /usr/local/lib/frostdeploy.
#
# install_helper <имя> [каталог] [права]
#   Третий аргумент нужен для юнитов systemd (0644) и для вендоренных бинарей:
#   тот же поиск источника и та же проверка «источник не root-owned» годятся
#   и для них, а вторая копия этой логики разъехалась бы с первой.
#   Выставляет FD_HELPER_CHANGED=true, если файл реально записан — по нему
#   вызывающий код решает, нужен ли systemctl daemon-reload.
FD_HELPER_CHANGED=false
install_helper() {
  local name="$1" src dest owner mode file_mode
  dest="${2:-/usr/local/lib/frostdeploy}/${name}"
  file_mode="${3:-0755}"
  FD_HELPER_CHANGED=false
  if ! src="$(find_asset "${name}")"; then
    log_warn "не найден ${name} — нет рядом со скриптом (файл едет в подписанном тарболе)"
    return 1
  fi
  # Источник может лежать в дереве релиза, которое принадлежит сервисному
  # пользователю. Тогда root, копируя оттуда, выполнил бы код, подсунутый
  # непривилегированным процессом. Уже установленный root-хелпер в таком случае
  # НЕ перезаписываем.
  owner="$(stat -c '%U' "${src}")"
  mode="$(stat -c '%a' "${src}")"
  # 0022 = group/other write. Восьмеричная арифметика, а не regexp по строке.
  if [[ "${owner}" != "root" ]] || (( (0${mode} & 0022) != 0 )); then
    if [[ -f "${dest}" ]] && ! cmp -s "${src}" "${dest}"; then
      log_warn "${name}: источник (${src}) не root-owned/доступен на запись — обновление ОТКЛОНЕНО"
      return 1
    fi
    log_warn "${name}: источник ${src} принадлежит ${owner} (${mode}) — ставлю, но проверь права дерева релиза"
  fi
  if [[ -f "${dest}" ]] && cmp -s "${src}" "${dest}"; then
    log_skip "${dest} — уже актуален"
    return 0
  fi
  FD_HELPER_CHANGED=true
  if [[ "${DRY_RUN}" == "true" ]]; then
    log_plan "будет установлен ${dest} (${file_mode} root:root)"
    return 0
  fi
  install -D -o root -g root -m "${file_mode}" "${src}" "${dest}"
  log_ok "${dest} установлен"
}

if [[ "${DRY_RUN}" != "true" ]]; then
  install -d -m 0755 -o root -g root /usr/local/lib/frostdeploy /etc/frostdeploy
  # Root-owned snapshots consumed by PID 1. Project accounts can mutate their
  # shared/env source, but never the path referenced by an installed unit.
  install -d -m 0700 -o root -g root /etc/frostdeploy/service-env
fi
# Список разрешённых корней проектов — его читают оба хелпера, чтобы не верить
# ни аргументам, ни окружению (sudo окружение всё равно вычищает).
install_file /etc/frostdeploy/base-dirs 0644 <<EOF
# Managed by FrostDeploy harden-host.sh — разрешённые корни проектов.
# fd-install-unit и fd-create-user не примут путь вне этих каталогов.
${BASE_DIR}
EOF
HELPERS_OK=true
install_helper fd-install-unit || HELPERS_OK=false
install_helper fd-create-user  || HELPERS_OK=false
install_helper fd-systemctl    || HELPERS_OK=false
# fd-run-build опускает сборку проекта под его собственного непривилегированного
# пользователя. Без него панель собирает под собой, и тогда `npm run build` любой
# зависимости читает .env панели, её базу и сокет Caddy — проверено на живом хосте.
install_helper fd-run-build    || HELPERS_OK=false

# fd-mtls живёт в /usr/local/bin, а не в lib/: это не хелпер для панели, а
# инструмент оператора. Его НЕТ и не должно быть в sudoers — приватный ключ CA
# должен быть недостижим для веб-процесса, иначе компромисс панели сразу даёт
# возможность выписать себе клиентский сертификат.
install_helper fd-mtls /usr/local/bin || log_warn "fd-mtls не установлен — mTLS для панели придётся настраивать вручную"

# ─── 8b2. Подсистема бэкапов ────────────────────────────────────────────────
#
# Всё здесь — «поставить и не включать»: агент, его хелпер, вендоренные бинари
# и три юнита. Таймеры НЕ включаются, потому что без учёток S3 (их кладёт
# провижининг с панели через fd-backup-config) юнит падал бы каждую ночь и
# приучал бы владельца игнорировать алерты бэкапа.
#
# Юниты ставятся ЗДЕСЬ, root'ом, а не через fd-install-unit: тот по контракту
# требует non-root User= из дерева проекта, запрещает AmbientCapabilities и не
# знает про .timer — то есть обязан отвергнуть юнит агента. Прецедент —
# fd-portal.service. Отсутствие любого из файлов НЕ роняет базовую линию:
# sshd/ufw/fail2ban важнее и не должны зависеть от бэкапов.
BACKUP_STATE_DIR="/var/lib/frostdeploy-backup"
BACKUP_CONF_DIR="/etc/frostdeploy/backup"
BACKUP_USER="fd-backup"

if ! id "${BACKUP_USER}" >/dev/null 2>&1; then
  # Те же флаги, что у fd-<project> (fd-create-user): системная учётка без
  # домашнего каталога и без шелла. Агенту не нужно ни то, ни другое — всё, что
  # ему нужно, даёт юнит: CAP_DAC_READ_SEARCH на чтение и ReadWritePaths на
  # запись ровно в один каталог.
  do_run "создан системный пользователь ${BACKUP_USER}" \
    useradd --system --no-create-home --shell /usr/sbin/nologin "${BACKUP_USER}" \
    || log_warn "не удалось создать ${BACKUP_USER} — бэкапы на этом хосте не поедут"
else
  log_skip "пользователь ${BACKUP_USER} уже есть"
fi

# ─── Агент в группе панели: access(2) не знает про capabilities (BKP-F11) ────
#
# Модель привилегий агента — «читаю всё через CAP_DAC_READ_SEARCH, не пишу
# никуда, кроме своего каталога». Для open(2) это работает. Но снимок панели
# делает node-инструмент, а better-sqlite3 ищет свой нативный модуль через
# библиотеку `bindings`, которая проверяет пути вызовом access(2) — а access(2)
# в ядре считает права по РЕАЛЬНОМУ uid и при неroot'овом реальном uid
# ОБНУЛЯЕТ эффективный набор capabilities. Итог, измеренный на живом хосте
# 2026-08-16: node прекрасно читает файлы, а access() на них же отвечает
# EACCES, и снимок платформы падает с «Could not find module root».
#
# Членство в группе панели закрывает дыру там, где capability бессильна.
# Новых прав это не даёт: всё, что открывает группа (/opt/frostdeploy 0750,
# data.db 0640), агент и так обязан читать — просто теперь это видит и
# access(2). Записи не появляется: group-write на этих путях нет.
#
# Только на хосте панели это и нужно (инструмент снимка есть только там), но
# делаем безусловно: команда идемпотентна, а «сработает не на всяком хосте» —
# худший вид инварианта.
if id "${BACKUP_USER}" >/dev/null 2>&1 && id "${FD_USER}" >/dev/null 2>&1; then
  fd_group="$(id -gn "${FD_USER}")"
  if id -nG "${BACKUP_USER}" | tr ' ' '\n' | grep -qx "${fd_group}"; then
    log_skip "${BACKUP_USER} уже в группе ${fd_group}"
  else
    do_run "${BACKUP_USER} добавлен в группу ${fd_group} (снимок панели)" \
      usermod -aG "${fd_group}" "${BACKUP_USER}" \
      || log_warn "не удалось добавить ${BACKUP_USER} в ${fd_group} — снимок панели будет падать"
  fi
fi

if [[ "${DRY_RUN}" == "true" ]]; then
  log_plan "будут созданы ${BACKUP_CONF_DIR} (0700 root:root) и ${BACKUP_STATE_DIR} (0750 ${BACKUP_USER}:группа ${FD_USER}, подкаталоги — 0750 ${BACKUP_USER})"
else
  # 0700 root:root: учётки S3 и пароль репозитория. Агент читает их не потому,
  # что они ему открыты, а потому что юнит даёт CAP_DAC_READ_SEARCH.
  install -d -m 0700 -o root -g root "${BACKUP_CONF_DIR}"
  if id "${BACKUP_USER}" >/dev/null 2>&1; then
    # ─── Группа каталога — панели, а не агента (BKP-F8) ──────────────────────
    #
    # Агент кладёт сюда last-<instance>.json — свой отчёт о прогоне, который
    # ЧИТАЕТ ПАНЕЛЬ, чтобы нарисовать строку бэкапа и не поднять ложную
    # тревогу. При группе агента панель (юзер ${FD_USER}) не проходит даже
    # каталог: живой прогон 2026-08-16 показывал красные точки на успешных
    # бэкапах — «Permission denied» выглядит как провал прогона.
    #
    # Каталог — привратник: 0750 root-агент:группа-панели пускает внутрь
    # только панель, а всё секретное (staging с незашифрованными копиями баз,
    # cache, restore) остаётся за своими 0750 ${BACKUP_USER}:${BACKUP_USER}.
    # Отчёт секретом не является — пути, счётчики и предупреждения.
    backup_state_group="$(id -gn "${FD_USER}" 2>/dev/null || echo "${BACKUP_USER}")"
    install -d -m 0750 -o "${BACKUP_USER}" -g "${backup_state_group}" "${BACKUP_STATE_DIR}"
    for sub in cache staging restore; do
      install -d -m 0750 -o "${BACKUP_USER}" -g "${BACKUP_USER}" "${BACKUP_STATE_DIR}/${sub}"
    done
    log_ok "${BACKUP_STATE_DIR} — 0750 ${BACKUP_USER}:${backup_state_group}, подкаталоги закрыты"
  fi
fi

# ─── Staging для гранулярного восстановления (BKP-F15) ──────────────────────
#
# `fd-restore-apply` принимает staged-дерево ТОЛЬКО из `~<вызывающий>/.fd-restore`
# — дом берётся из passwd, единственного источника, которым вызывающий не
# управляет. На хосте панели вызывающий — ${FD_USER}, его дом по passwd это
# каталог установки, а сам каталог установки панель записывать не может:
# ProtectSystem=strict делает /opt read-only в её namespace, и в ReadWritePaths
# открыт РОВНО этот подкаталог (шире открывать нельзя — там же лежат релизы и
# .env). Значит создать его должен root заранее, здесь.
#
# На клиентском сервере панель ходит root'ом, и там это не нужно — поэтому
# блок молча пропускается, если дома нет.
if id "${FD_USER}" >/dev/null 2>&1; then
  fd_home="$(getent passwd "${FD_USER}" | cut -d: -f6)"
  if [[ -n "${fd_home}" && -d "${fd_home}" ]]; then
    if [[ "${DRY_RUN}" == "true" ]]; then
      log_plan "будет создан ${fd_home}/.fd-restore (0700 ${FD_USER}) — staging восстановления"
    else
      # if/else, а не `A && B || C` (SC2015): в форме с `||` предупреждение
      # печаталось бы и при УСПЕШНОМ install, стоило бы log_ok вернуть
      # ненулевой код (сломанный tty, закрытый stdout).
      if install -d -m 0700 -o "${FD_USER}" -g "$(id -gn "${FD_USER}")" "${fd_home}/.fd-restore"; then
        log_ok "${fd_home}/.fd-restore — 0700 ${FD_USER} (staging восстановления)"
      else
        log_warn "не удалось создать ${fd_home}/.fd-restore — гранулярное восстановление не поедет"
      fi
    fi
  fi
fi

install_helper fd-backup        || log_warn "fd-backup не установлен — бэкапы на этом хосте не поедут"
install_helper fd-backup-config || log_warn "fd-backup-config не установлен — панель не сможет доставить учётки бэкапа"
install_helper fd-restore-apply || log_warn "fd-restore-apply не установлен — гранулярное восстановление с панели работать не будет"
# fd-db — шестой валидирующий хелпер (задача П6, «БД как сервис»). Ставится
# рядом с остальными и НИЧЕГО не включает: postgresql появляется на хосте
# только когда владелец нажал «Создать PostgreSQL» в панели (`fd-db --ensure`).
# Ставить СУБД в базовую линию каждому клиенту, который её не просил, — это
# лишний демон на порту и лишний апдейт в чужой ответственности.
install_helper fd-db            || log_warn "fd-db не установлен — управляемый PostgreSQL с панели работать не будет"

# ─── 8b3. Съёмщик превью (ROADMAP §3.12) ────────────────────────────────────
#
# Тот же принцип, что у бэкапов для стейджинга: файлы едут на КАЖДЫЙ хост
# (панели и управляемый — списки должны совпадать, docs/map/release-dist.md),
# а вот что происходит дальше — по решению владельца 06.09.2026 — расходится.
# Здесь только СТЕЙДЖИНГ файлов; РЕШЕНИЕ «ставить браузер или нет» и сам вызов
# `fd-screenshot-setup --install` — в самом конце скрипта, секция 9
# (`screenshot_autoinstall_run`), НАМЕРЕННО ПОСЛЕ verification gate: закачка
# по сети не должна занимать время ДО того, как sudoers (8c ниже), ufw, sshd
# и остальная базовая линия уже применены. Оборванная закачка (Ctrl-C,
# зависшая сеть) в такой раскладке оставляет базовую линию целой, а автора
# следующего чтения — с одним местом, а не двумя, где искать логику.
#
# Юзера `fd-screenshot` здесь НЕ заводим, в отличие от `fd-backup`. Разница
# по существу: бэкапы — часть базовой линии (хост без бэкапов дефектен), а
# превью — украшение карточки проекта. Заводить на КАЖДОМ клиентском сервере
# unix-аккаунт под фичу, которую там никто не включал, — это лишняя запись в
# passwd на чужой машине. Аккаунт заводит `fd-screenshot-setup`, вместе с
# браузером — и НИ ТОГО, ни другого этот файл на управляемых серверах не
# запускает (секция 9, `screenshot_autoinstall_decision`, гейт `--panel-host`).
#
# fd-screenshot-setup живёт в /usr/local/bin (как fd-mtls, а не как
# валидирующие хелперы в lib/): это инструмент ОПЕРАТОРА, его нет и не должно
# быть в sudoers. Панель его НЕ зовёт никогда и сейчас — см.
# docs/map/security.md, инвариант 1. Меняется другое: харднинг зовёт его сам,
# root-ом, root-ом же и был запущен — той же властью, которой ставит
# fd-backup и заводит юзера fd-backup чуть выше по этой секции.
#
# ─── Три прежних довода за «отдельная ручная команда» — и что из них устарело
#
#   1. sudoers. Панель не должна получить грант на установку пакетов и
#      закачку 114 МБ по сети — компрометация панели тогда компрометировала
#      бы root. Актуален БЕЗ ИЗМЕНЕНИЙ: этот файл по-прежнему НЕ добавляет
#      fd-screenshot-setup в sudoers, звать его продолжает только root,
#      вручную или из harden-host.sh/prepare-host.sh.
#   2. вес тарбола — 150–280 МБ к КАЖДОМУ релизу ради необязательной
#      картинки, а парк обновляется по нескольку раз в неделю. Тоже без
#      изменений: браузер по-прежнему не едет в тарболе, качается на хосте.
#      Довод был против «класть браузер в релиз», а не против «команда,
#      которая его качает, запускается автоматически» — второе автоустановка
#      и делает.
#   3. unix-юзер на КАЖДОМ управляемом сервере под фичу, которую там никто
#      не включал. Единственный довод, который автоустановка снимает НЕ
#      частично: она вообще не выполняется на управляемых серверах (флаг
#      `--panel-host`, который передаёт только `prepare-host.sh`) — там её
#      как не было, так и нет.
#
# Решение владельца 06.09.2026 (ROADMAP §3.12): ручная команда
# `sudo fd-screenshot-setup --install` работала штатно только на бумаге —
# продакшн 203.31.40.195 простоял без превью неделями именно потому, что
# формально необязательный шаг никто не выполнил, а панель молча писала в
# журнал «На хосте панели нет браузера», неотличимо от любой другой штатной
# деградации. Автоустановка — best-effort повтор ТОЙ ЖЕ команды на каждом
# `frostdeploy update` (и при первой установке), а не новый механизм: ручной
# путь (`--install`/`--remove`) остаётся рабочим для того, кто хочет вмешаться
# сам или переустановить браузер после сбоя.
#
# ─── Инвариант 10 release-dist.md — карве-аут прописан в самом инварианте ────
#
# «Ни один бинарь не скачивается на клиентском хосте» до сих пор не нарушен —
# см. карве-аут внутри самого инварианта 10 (docs/map/release-dist.md): та же
# fail-closed модель проверки (пин версии+SHA256, несовпадение = падение и
# НИЧЕГО по целевому пути), но скачивание теперь ВНУТРИ цепочки обновления
# (harden-host.sh зовётся из каждого `frostdeploy update`) и ограничено по
# времени (curl-таймауты в fd-screenshot-setup + `timeout` вокруг всего
# `--install` в секции 9) — зависшая сеть не блокирует раскатку релиза.
install_helper fd-screenshot-run \
  || log_warn "fd-screenshot-run не установлен — превью сайтов сниматься не будут"
# SCREENSHOT_SETUP_STAGED — читает секция 9: `install_helper` в DRY_RUN ничего
# не пишет на диск (только печатает план), поэтому `[[ -x "${SCREENSHOT_SETUP_BIN}" ]]`
# там был бы пуст даже когда установка РЕАЛЬНО произошла бы без --dry-run —
# и dry-run отчёт молчал бы о планируемой автоустановке браузера целиком.
SCREENSHOT_SETUP_STAGED=false
# shellcheck disable=SC2015 # A && B || C безопасен: B — присваивание
# переменной, оно не проваливается никогда, поэтому C выполняется только
# когда падает A (install_helper), ровно как и задумано.
install_helper fd-screenshot-setup /usr/local/bin && SCREENSHOT_SETUP_STAGED=true \
  || log_warn "fd-screenshot-setup не установлен — браузер для превью поставить будет нечем"

# Бинари едут в подписанном тарболе (build/vendor-pins.sh + fetch-vendor.sh в
# CI) и стейджатся сюда prepare-host.sh. FD_ASSET_NO_FETCH запрещает докачку:
# исполняемый файл, который будет ходить по всему дереву клиента, обязан
# приехать из подписанного релиза, а не «по тому же TLS-каналу».
FD_ASSET_NO_FETCH=true
for vendored in restic sqlite3; do
  install_helper "${vendored}" \
    || log_warn "${vendored} не установлен — агент бэкапа не запустится (положи из релизного тарбола)"
done
FD_ASSET_NO_FETCH=false

UNITS_CHANGED=false
# fd-screenshot@.service ставится вместе с юнитами бэкапа тем же способом и по
# той же причине (fd-install-unit по контракту обязан отвергнуть оба: он ждёт
# User= из дерева проекта). Он инертен, пока нет браузера и юзера, — их даёт
# `fd-screenshot-setup --install`.
for unit in "fd-backup@.service" "fd-backup@.timer" "fd-backup-alert@.service" "fd-screenshot@.service"; do
  if install_helper "${unit}" /etc/systemd/system 0644; then
    if [[ "${FD_HELPER_CHANGED}" == "true" ]]; then UNITS_CHANGED=true; fi
  else
    log_warn "${unit} не установлен — соответствующая подсистема (бэкапы/превью) не поедет"
  fi
done

# fd-selfupdate.service — root-oneshot самообновления панели (спека
# 2026-09-07-self-update-design.md). Только ХОСТ ПАНЕЛИ: на управляемом
# сервере нет ни панели, ни /usr/local/bin/frostdeploy, и юнит там был бы
# ложью. Тот же гейт --panel-host, что у автоустановки съёмщика (секция 9);
# файл при этом лежит в ОБОИХ staging-списках, чтобы bootstrap не печатал
# ложное «не найден». Не enable: запускает его панель по требованию
# (`fd-systemctl start fd-selfupdate.service` — общий валидирующий helper).
if [[ "${PANEL_HOST}" == "true" ]]; then
  if install_helper "fd-selfupdate.service" /etc/systemd/system 0644; then
    if [[ "${FD_HELPER_CHANGED}" == "true" ]]; then UNITS_CHANGED=true; fi
  else
    log_warn "fd-selfupdate.service не установлен — обновление панели из интерфейса будет недоступно (ручной frostdeploy update работает)"
  fi
else
  log_skip "fd-selfupdate.service — не хост панели, юнит не ставится"
fi
if [[ "${UNITS_CHANGED}" == "true" && "${DRY_RUN}" != "true" ]]; then
  do_run "systemd перечитал юниты бэкапа" systemctl daemon-reload
fi

# 8c. sudoers. Одна копия для обоих скриптов — рассинхрон whitelist'а с кодом
#     (аудит C-3: разрешён fd-app-*, код создаёт fd-*; chgrp/chmod/userdel не
#     разрешены вовсе → на хосте не было ни одного fd-* юзера и per-site
#     изоляция молча не работала) был прямым следствием двух копий.
# rename-frozen: имя файла в sudoers.d менять нельзя. Скрипт ПЕРЕЗАПИСЫВАЕТ ровно
# этот путь и ничего не удаляет: под новым именем старый /etc/sudoers.d/frostdeploy
# останется на клиентских серверах действовать вечно, отдавая гранты, которые мы
# считаем отозванными, а самопроверка застрявших грантов (ниже по файлу) будет
# смотреть не туда и молчать.
SUDOERS_FILE="/etc/sudoers.d/frostdeploy"
SUDOERS_TMP="${WORKDIR}/sudoers.frostdeploy"
cat > "${SUDOERS_TMP}" <<EOF
# FrostDeploy — least-privilege whitelist.
# Managed by scripts/harden-host.sh: правь скрипт, этот файл перезаписывается.
#
# У двух хелперов НЕТ спецификации аргументов, то есть разрешены любые. Это
# осознанно: они root-owned и валидируют свои аргументы САМИ, в коде. Выражать
# ограничение глобом здесь нельзя — sudo сравнивает аргументы через fnmatch()
# по СКЛЕЕННОЙ в одну строку argv и БЕЗ FNM_PATHNAME, поэтому '*' матчит и
# пробел, и '/'. Прошлая версия этого файла попалась ровно на этом:
#   * 'tee /etc/systemd/system/fd-*.service' — глоб ограничивал имя файла,
#     а СОДЕРЖИМОЕ юнита приходило на stdin: User=root + любой ExecStart и
#     'systemctl start fd-*' давали uid 0 (аудит C-3, CRITICAL, подтверждено
#     на живом хосте). Теперь юнит устанавливает fd-install-unit, который
#     требует явный non-root User=, отклоняет ExecStartPre/Post,
#     AmbientCapabilities, CapabilityBoundingSet, PermissionsStartOnly и
#     ReadWritePaths вне дерева проекта, и сам делает daemon-reload.
#   * 'chown -R fd-app-* ${BASE_DIR}/*' разрешал
#     'chown -R fd-app-x ${BASE_DIR}/../../etc' — '*' съедал '/..'.
#   * трейлинг-'*' в 'useradd … fd-app-*' проглатывал лишние аргументы:
#     '… fd-app-x -o -u 0' создавал второй UID-0 аккаунт.
# Оба этих правила заменены на fd-create-user с фиксированными флагами.
#
# Прямых systemctl-грантов здесь нет: sudo склеивает argv перед fnmatch, и
# хвостовой fd-* проглатывает второй unit, путь и дополнительные опции.
# fd-systemctl проверяет исходный argc, глагол и имя до вызова systemctl.
${FD_USER} ALL=(root) NOPASSWD: /usr/local/lib/frostdeploy/fd-install-unit
${FD_USER} ALL=(root) NOPASSWD: /usr/local/lib/frostdeploy/fd-create-user
# fd-run-build понижает привилегии сборки до fd-<project>. Тоже без спецификации
# аргументов и по той же причине: он проверяет пользователя (имя регэкспом И uid
# через getent), каталог (canonical-путь внутри разрешённых корней) и переменные
# окружения (никаких LD_*) сам, в коде. И скрипт сборки, И её окружение приходят
# на stdin одним кадром (--env-stdin, QA F-2), а не аргументами, поэтому не
# попадают ни в ps, ни в журнал sudo. Именно отсутствие спецификации аргументов
# позволило поменять argv-контракт хелпера, не трогая эту строку: грант «можно
# запускать вот этот root-owned файл» покрывает любой набор аргументов, а
# ограничивать их глобом здесь нельзя (fnmatch по склеенной argv, см. выше).
${FD_USER} ALL=(root) NOPASSWD: /usr/local/lib/frostdeploy/fd-run-build
# fd-backup-config кладёт учётки S3 и пароль restic-репозитория в
# /etc/frostdeploy/backup (0700 root) — туда панель под ProtectSystem=strict не
# дотянется даже с sudo tee, и это ровно то свойство, ради которого секреты
# бэкапа живут в /etc, а не в /var/lib. Спецификации аргументов снова нет, по
# той же причине, что у трёх соседей: инстанс сверяется с ^(platform|sites)$ в
# коде, ключи — с allowlist'ом, а конфиг приходит на stdin и потому не виден ни
# в ps, ни в журнале sudo. Режима чтения у хелпера нет вообще: скомпрометированная
# панель может перенаправить БУДУЩИЕ бэкапы, но не вычитать уже лежащие учётки.
${FD_USER} ALL=(root) NOPASSWD: /usr/local/lib/frostdeploy/fd-backup-config
# fd-restore-apply применяет staged-восстановление (панель restic'ом кладёт
# дерево в ~${FD_USER}/.fd-restore/<uuid>, хелпер копирует его в
# <root>/<slug>/shared/ с владением fd-<slug>). Спецификации аргументов нет по
# той же причине, что у четырёх соседей: slug сверяется с ^[a-z0-9-]+$ в коде,
# --from обязан realpath'ом лежать под ~/.fd-restore, каждый целевой путь —
# внутри shared/ ПОСЛЕ разрешения симлинков живого дерева, симлинк в staged-
# дереве — отказ целиком, удалений нет вовсе. Секретов у хелпера нет.
${FD_USER} ALL=(root) NOPASSWD: /usr/local/lib/frostdeploy/fd-restore-apply
# fd-db — управляемый PostgreSQL (задача П6). Панель получает хелпер ЦЕЛИКОМ,
# без спецификации аргументов, по той же причине, что и пять соседей: слаг
# сверяется регэкспом ^[a-z][a-z0-9-]{0,28}$ в коде, имена роли и базы всегда
# ВЫВОДЯТСЯ (fdb_<slug>), а пароль приходит на stdin и внутрь SQL попадает
# только psql-переменной (:'pw'), никогда конкатенацией. Новый глагол внутри
# УЖЕ разрешённого хелпера строку не меняет и менять не должен (инвариант 1
# карты security.md) — так с §3.18 приехал глагол --restore: дамп у него тоже
# на stdin, а не путём в argv, поэтому права звать pg_restore с произвольными
# аргументами панель по-прежнему не получает.
# ВНИМАНИЕ: это тело незакавыченного heredoc (см. 'cat > ... <<EOF' выше —
# он обязан раскрывать ${FD_USER}). Обратные кавычки и <угловые скобки> здесь
# НЕ комментарий, а подстановка команды с перенаправлением: ровно так сгорел
# QA F-24. Пиши имена глаголов и путей без кавычек-акцентов.
${FD_USER} ALL=(root) NOPASSWD: /usr/local/lib/frostdeploy/fd-db
${FD_USER} ALL=(root) NOPASSWD: /usr/local/lib/frostdeploy/fd-systemctl
# У бэкап-агента гранта на fd-db НЕТ — и это не упущение (§6.23, BKP-F24).
# Раньше здесь стояла строка '${BACKUP_USER} … fd-db --dump *'. Она была
# написана верно и разобрана верно, но воспользоваться ею было НЕЛЬЗЯ:
# юнит fd-backup@.service держит NoNewPrivileges=yes (плюс RestrictSUIDSGID,
# который его подразумевает), а sudo — setuid, и под этим флагом ядро
# повышения привилегий не даёт. Грант был недостижим по устройству и три
# недели молча ронял дампы всех управляемых баз при зелёном отчёте.
# Теперь агент ходит своей ролью Postgres по локальному сокету
# (peer-аутентификация, роль заводит fd-db) — ни sudo, ни root, ни пароля
# на диске. Регресс: scripts/__tests__/backup-provisioning-wiring.test.ts.
EOF
# visudo -cf ВСЕГДА до установки: битый файл в sudoers.d ломает sudo целиком.
if ! visudo -c -f "${SUDOERS_TMP}" >/dev/null; then
  log_err "sudoers validation failed — файл НЕ установлен"
fi
if [[ -f "${SUDOERS_FILE}" ]] && cmp -s "${SUDOERS_TMP}" "${SUDOERS_FILE}" \
   && [[ "$(stat -c '%a' "${SUDOERS_FILE}")" == "440" ]]; then
  log_skip "${SUDOERS_FILE} — уже актуален"
elif [[ "${DRY_RUN}" == "true" ]]; then
  log_plan "будет записан ${SUDOERS_FILE} (440): только валидирующие root-хелперы"
  log_plan "будут УДАЛЕНЫ гранты: tee юнита, rm -f юнита, useradd fd-app-*, chown -R fd-app-*, daemon-reload"
else
  install -o root -g root -m 0440 "${SUDOERS_TMP}" "${SUDOERS_FILE}"
  log_ok "${SUDOERS_FILE}: только валидирующие хелперы"
  # Жёсткая связка: грант на 'tee' убран, значит пайплайн ОБЯЗАН звать хелперы.
  # Пока server/src/pipeline/* этого не делает, деплой node-проектов упадёт на
  # «Installing unit» — и это правильнее, чем оставить дыру C-3 открытой.
  log_warn "пайплайн должен ставить юниты через fd-install-unit, а юзеров — через"
  log_warn "  fd-create-user. Старые вызовы 'sudo tee /etc/systemd/system/fd-*.service',"
  log_warn "  'sudo useradd/chgrp/chmod/userdel' и 'sudo systemctl daemon-reload'"
  log_warn "  БОЛЬШЕ НЕ РАЗРЕШЕНЫ. Если панель их ещё использует — обнови её."
fi

# Все файлы в sudoers.d должны быть 440 — sudo игнорирует group/world-writable,
# но молча, и такой файл выглядит рабочим.
shopt -s nullglob
for f in /etc/sudoers.d/*; do
  cur="$(stat -c '%a' "${f}")"
  [[ "${cur}" == "440" ]] && continue
  do_run "$(basename "${f}") → 440 (было ${cur})" chmod 440 "${f}"
done
shopt -u nullglob

# ═══════════════════════════════════════════════════════════════════════════
section "9. Проверка (verification gate)"
# ═══════════════════════════════════════════════════════════════════════════

# ─── Автоустановка браузера съёмщика превью (ROADMAP §3.12, 06.09.2026) ─────
#
# ПОЧЕМУ ЗДЕСЬ, а не рядом со стейджингом файлов (секция 8b3, выше). Это сеть
# и apt на ЧУЖОМ хосте — единственный шаг во всём скрипте, который может
# зависнуть на произвольное время. Раньше он стоял ДО sudoers (8c) и всех
# остальных шагов ниже: Ctrl-C или зависший storage.googleapis.com посреди
# закачки обрывал скрипт, не дойдя до sudoers, — полузахардненный хост.
# Здесь, в самом конце, после verification gate, это уже не бьёт по базовой
# линии: она либо УЖЕ полностью применена, либо `log_err` ниже уже остановил
# скрипт кодом 1 раньше, чем мы сюда дойдём (критичный/`--strict` провал
# гейта — плохой момент тратить время на необязательный браузер).
#
# screenshot_autoinstall_decision <panel_host 0/1> <opt_out 0/1> <mem_kib>
#                                  <status_browser> <status_user> → печатает
#                                  `install` или `skip:<причина>`.
# Вся политика «ставить или нет» — одной чистой функцией, по образцу
# swap_target_mib (секция 3d) — ровно затем, чтобы её можно было гонять
# настоящей в тесте, а не пересобирать логику отдельно в JS.
#   * не хост панели → skip:not-panel-host (управляемый сервер — молчим,
#     это штатное разделение, не осечка);
#   * --no-screenshots/FD_NO_SCREENSHOTS ИЛИ файл-сентинел
#     /etc/frostdeploy/no-screenshots уже лежит → skip:opted-out;
#   * браузер И юзер уже есть (оба поля "browser"/"user" из --status
#     непустые/"yes") → skip:already-installed. Требуем ОБА, а не только
#     браузер: зеркальное недоустановленное состояние — браузер стоит, а
#     `useradd` в своё время упал на осиротевшей группе (тот же класс, что
#     PLT-F14) или пользователь просто снесён руками — было бы иначе вечным и
#     молчаливым: `--status` каждый следующий update видел бы непустой
#     "browser" и НАВСЕГДА печатал skip, хотя переустановка (идемпотентная,
#     `ensure_user`/`ensure_dirs` безопасно повторяемы) её бы вылечила;
#   * `SWAP_LOW_MEM_KIB` (секция 3d, 1.5 ГиБ) — тот же порог, что у swap,
#     переиспользован намеренно: юнит `fd-screenshot@.service` держит
#     `MemoryMax=1G`, и на тарифе «1 ГБ» браузер под этим лимитом будет
#     тереть подкачку на той же машине, которая ею собирает фронтенды (сам
#     `MemoryMax` не «роняет хост» — он просто убивает cgroup юнита) →
#     skip:low-mem;
#   * иначе → install.
screenshot_autoinstall_decision() {
  local panel_host="$1" opt_out="$2" mem_kib="$3" status_browser="$4" status_user="${5:-no}"
  if [[ "${panel_host}" != "1" ]]; then printf 'skip:not-panel-host'; return 0; fi
  if [[ "${opt_out}" == "1" ]]; then printf 'skip:opted-out'; return 0; fi
  if [[ -n "${status_browser}" && "${status_user}" == "yes" ]]; then
    printf 'skip:already-installed'; return 0
  fi
  if [[ "${mem_kib}" -lt "${SWAP_LOW_MEM_KIB}" ]]; then printf 'skip:low-mem'; return 0; fi
  printf 'install'
}

SCREENSHOT_SETUP_BIN="/usr/local/bin/fd-screenshot-setup"
# Сентинел отказа (I4, живёт дольше одного вызова harden-host.sh). Ставит его
# `fd-screenshot-setup --remove` (см. сам файл) и явный отказ здесь
# (--no-screenshots/FD_NO_SCREENSHOTS) — без файла отказ не пережил бы
# следующий `frostdeploy update`: sudo вычищает окружение, install.sh не
# передаёт флаг, а вспомнить «владелец просил не ставить» скрипту больше
# неоткуда. /etc/frostdeploy уже существует к этому месту скрипта — его
# заводит секция 8b (install -d ... /etc/frostdeploy), поэтому mkdir здесь
# защитный, а не обязательный.
SCREENSHOT_OPT_OUT_FILE="/etc/frostdeploy/no-screenshots"
if [[ "${PANEL_HOST}" == "true" && "${INSTALL_SCREENSHOTS}" == "false" && "${DRY_RUN}" != "true" ]]; then
  install -d -m 0755 -o root -g root /etc/frostdeploy 2>/dev/null || true
  # N2: под `set -e` неудачная запись (ro /etc, каталог с тем же именем) —
  # это последняя команда `||`-списка, и её ненулевой код уронил бы
  # harden-host.sh ЗДЕСЬ, до verification gate, — тот самый полузахардненный
  # хост, которого чинил перенос блока в конец скрипта (I2). Никогда не
  # фатально: отказ записать сентинел не должен стоить всей базовой линии.
  [[ -f "${SCREENSHOT_OPT_OUT_FILE}" ]] || : > "${SCREENSHOT_OPT_OUT_FILE}" 2>/dev/null \
    || log_warn "не удалось записать ${SCREENSHOT_OPT_OUT_FILE} — ближайший frostdeploy update может поставить браузер снова"
fi

screenshot_autoinstall_run() {
  if [[ ! -x "${SCREENSHOT_SETUP_BIN}" ]]; then
    # M2: в DRY_RUN install_helper НИЧЕГО не пишет на диск (только печатает
    # план), поэтому бинарника здесь может не быть даже там, где реальный
    # прогон его поставит и продолжит автоустановкой. Не молчим об этом.
    if [[ "${DRY_RUN}" == "true" && "${SCREENSHOT_SETUP_STAGED}" == "true" ]]; then
      log_plan "после установки fd-screenshot-setup здесь будет решено, ставить ли браузер для превью (память, --panel-host, --no-screenshots, --status)"
    fi
    return 0
  fi

  local panel_flag=0 opt_out_flag=0 status_json status_browser="" status_user="no" decision
  [[ "${PANEL_HOST}" == "true" ]] && panel_flag=1
  if [[ "${INSTALL_SCREENSHOTS}" == "false" ]] || [[ -f "${SCREENSHOT_OPT_OUT_FILE}" ]]; then
    opt_out_flag=1
  fi
  # --status не трогает диск и не требует root (шапка fd-screenshot-setup) —
  # безопасно звать даже в dry-run.
  if [[ "${panel_flag}" == "1" ]]; then
    status_json="$("${SCREENSHOT_SETUP_BIN}" --status 2>/dev/null || echo '{}')"
    status_browser="$(printf '%s' "${status_json}" | sed -n 's/.*"browser":"\([^"]*\)".*/\1/p')"
    status_user="$(printf '%s' "${status_json}" | sed -n 's/.*"user":"\([^"]*\)".*/\1/p')"
  fi
  decision="$(screenshot_autoinstall_decision \
    "${panel_flag}" "${opt_out_flag}" "${MEM_KIB}" "${status_browser}" "${status_user}")"

  case "${decision}" in
    install)
      if [[ "${DRY_RUN}" == "true" ]]; then
        log_plan "будет запущен fd-screenshot-setup --install (браузер для превью)"
        return 0
      fi
      log_info "браузера для превью ещё нет (или установлен не до конца) — ставлю (fd-screenshot-setup --install)"
      # НИКОГДА не фатально: сеть, apt или snap на чужом хосте — не наша
      # ответственность, а обновление панели важнее необязательной картинки.
      # Двойная граница по времени (release-dist.md, инвариант 10): curl
      # ВНУТРИ fd-screenshot-setup уже ограничен по месту (connect/max-time/
      # speed), а `timeout` здесь — общий бэкстоп на ВЕСЬ `--install`,
      # включая `apt-get`, у которого своих таймаутов нет вовсе.
      local rc
      if timeout -k 60 900 "${SCREENSHOT_SETUP_BIN}" --install </dev/null; then
        rc=0
      else
        rc=$?
      fi
      case "${rc}" in
        0) ;;
        130)
          # SIGINT — оператор сам прервал закачку (Ctrl-C при ручном запуске
          # с TTY). Это НЕ сетевая осечка, и растворять её в общем
          # `log_warn` нечестно — честно прекращаем работу тем же кодом,
          # а не продолжаем как будто ничего не случилось (базовая линия
          # к этому моменту уже применена и verification gate уже прошёл).
          log_warn "автоустановка браузера прервана (Ctrl-C) — доустанови вручную: sudo fd-screenshot-setup --install"
          exit 130
          ;;
        124)
          log_warn "автоустановка браузера не уложилась в 15 минут (timeout 900, сеть или apt?) — поставь вручную: sudo fd-screenshot-setup --install"
          ;;
        *)
          log_warn "автоустановка браузера для превью не удалась — поставь вручную: sudo fd-screenshot-setup --install"
          ;;
      esac
      ;;
    skip:opted-out)
      log_info "браузер для превью не ставлю: --no-screenshots (или ранее sudo fd-screenshot-setup --remove)"
      ;;
    skip:low-mem)
      log_warn "RAM $(( MEM_KIB / 1024 )) МиБ — браузер для превью не ставлю: юниту нужен MemoryMax=1G, а браузер под этим лимитом будет тереть подкачку на той же машине, которая ею собирает фронтенды"
      log_warn "  поставить осознанно на свой риск: sudo fd-screenshot-setup --install"
      ;;
    skip:already-installed)
      log_skip "браузер для превью уже установлен"
      ;;
    skip:not-panel-host)
      : # управляемый сервер — съёмщик живёт только на хосте панели, тишина штатная
      ;;
  esac
}

if [[ "${DRY_RUN}" == "true" ]]; then
  echo ""
  log_info "DRY RUN: ничего не изменено. Запусти без --dry-run, чтобы применить."
  screenshot_autoinstall_run
  exit 0
fi

pass() { echo -e "   ${GREEN}PASS${NC}  $1"; }
# WARN — «проверено, применено не всё, и это осознанно»: не PASS (базовая линия
# не полная) и не FAIL (ронять из-за этого установку нечестно).
warn_check() { echo -e "   ${YELLOW}WARN${NC}  $1"; }
fail() {
  echo -e "   ${RED}FAIL${NC}  $1"
  VERIFY_FAILS=$((VERIFY_FAILS + 1))
  if [[ "${2:-}" == "crit" ]]; then VERIFY_CRIT=$((VERIFY_CRIT + 1)); fi
}

EFF="$(sshd_effective)"
if [[ -z "${EFF}" ]]; then
  fail "sshd: не удалось получить эффективный конфиг (sshd -T) — проверь вручную"
else
  if grep -qi '^passwordauthentication no' <<<"${EFF}"; then
    pass "sshd: PasswordAuthentication no"
  elif [[ "${KEEP_PASSWORD_LOGIN}" == "true" ]]; then
    # Не FAIL: пароли оставлены СОЗНАТЕЛЬНО (5c-bis) — на хосте нет ключей, и
    # снять их значило бы запереть оператора снаружи. Провалить на этом
    # установку тоже нельзя: остальная базовая линия применена и полезна.
    warn_check "sshd: вход по паролю оставлен — на хосте нет authorized_keys"
    echo "         положи ключ (ssh-copy-id) и перезапусти harden-host.sh"
  else
    fail "sshd: вход по паролю НЕ отключён" crit
  fi
  # without-password = устаревшее написание prohibit-password (см. секцию 5).
  if grep -qiE '^permitrootlogin (prohibit-password|without-password|no|forced-commands-only)' <<<"${EFF}"; then
    pass "sshd: PermitRootLogin $(grep -i '^permitrootlogin' <<<"${EFF}" | awk '{print $2}')"
  elif [[ "${KEEP_PASSWORD_LOGIN}" == "true" ]]; then
    warn_check "sshd: root входит по паролю — на хосте нет authorized_keys"
  else
    fail "sshd: root может входить по паролю" crit
  fi
  if grep -qi '^kbdinteractiveauthentication no' <<<"${EFF}"; then
    pass "sshd: KbdInteractiveAuthentication no"
  else
    fail "sshd: KbdInteractiveAuthentication не отключён"
  fi
fi

if ! command -v ufw >/dev/null 2>&1; then
  # Не crit: без ufw хардненить файрвол нечем, и ронять из-за этого провижининг
  # бессмысленно — оператор должен поставить ufw и перезапустить скрипт.
  fail "ufw не установлен — файрвол не под контролем FrostDeploy"
else
  UFW_V="$(ufw status verbose 2>/dev/null || true)"
  if grep -q 'deny (incoming)' <<<"${UFW_V}" && grep -q 'allow (outgoing)' <<<"${UFW_V}"; then
    pass "ufw: default deny incoming / allow outgoing"
  else
    fail "ufw: политика по умолчанию НЕ deny incoming / allow outgoing" crit
  fi
  # Не crit: сайты работают и по TCP. Это индикатор для уже поднятых серверов,
  # которых прошлая версия скрипта оставила без UDP/443 — Caddy анонсирует
  # HTTP/3 всё равно, браузер пробует QUIC и упирается в тишину. Лечится
  # повторным прогоном этого же скрипта.
  if grep -qE '^443(/udp| \(v6\)/udp)|443/udp' <<<"${UFW_V}"; then
    pass "ufw: 443/udp открыт (HTTP/3)"
  else
    fail "ufw: 443/udp закрыт — Caddy анонсирует HTTP/3, а QUIC не проходит (перезапусти этот скрипт)"
  fi
fi

if fail2ban-client status sshd >/dev/null 2>&1; then
  pass "fail2ban: jail sshd активен"
else
  fail "fail2ban: jail sshd не активен"
fi

if systemctl is-active unattended-upgrades >/dev/null 2>&1; then
  pass "unattended-upgrades: active"
else
  fail "unattended-upgrades: не активен"
fi

# Не crit: сервер работает и с уехавшими часами — просто врёт про время и рано
# или поздно ломает TOTP. Первый прогон после установки демона обычно ещё
# показывает `no` (синхронизация занимает секунды), поэтому текст зовёт
# перепроверить, а не пугает.
if [[ "$(timedatectl show -p NTPSynchronized --value 2>/dev/null)" == "yes" ]]; then
  pass "часы: синхронизированы по NTP"
else
  fail "часы: НЕ синхронизированы — TOTP-окно ±30 с и расписания поедут (timedatectl)"
fi

# Память: не crit — сервер работает и без swap, просто первая же тяжёлая сборка
# уезжает в OOM, и выглядит это как поломка панели, а не как нехватка памяти.
if [[ "${MEM_KIB}" -ge "${SWAP_LOW_MEM_KIB}" ]]; then
  pass "память: $(( MEM_KIB / 1024 )) МиБ RAM — swap не обязателен"
elif has_swap; then
  pass "память: $(( MEM_KIB / 1024 )) МиБ RAM, swap подключён"
else
  fail "память: $(( MEM_KIB / 1024 )) МиБ RAM и НЕТ swap — сборки фронтенда будут падать по OOM"
fi

if [[ "${HELPERS_OK}" == "true" ]] \
   && [[ -x /usr/local/lib/frostdeploy/fd-install-unit ]] \
   && [[ -x /usr/local/lib/frostdeploy/fd-create-user ]] \
   && [[ -x /usr/local/lib/frostdeploy/fd-systemctl ]] \
   && [[ -x /usr/local/lib/frostdeploy/fd-run-build ]]; then
  pass "валидирующие хелперы установлены (unit, user, systemctl, build)"
else
  fail "валидирующие хелперы отсутствуют — деплой node-проектов не заработает"
fi
# Ретрофит §6.4: ни один каталог проекта не должен читаться посторонней
# локальной учёткой. Не crit — это утечка кода, а не root, и ронять из-за неё
# провижининг нечестно; но молчать тоже нельзя: до ретрофита так жил весь парк.
WORLD_READABLE=""
if [[ -d "${BASE_DIR}" ]]; then
  shopt -s nullglob
  for d in "${BASE_DIR}" "${BASE_DIR}"/*/ "${BASE_DIR}"/*/releases; do
    [[ -d "${d}" && ! -L "${d%/}" ]] || continue
    m="$(stat -c '%a' "${d}" 2>/dev/null || echo '')"
    [[ -n "${m}" ]] || continue
    if (( (0${m} & 0006) != 0 )); then WORLD_READABLE+=" ${d%/}"; fi
  done
  shopt -u nullglob
fi
if [[ -z "${WORLD_READABLE}" ]]; then
  pass "дерево проектов: посторонние локальные учётки его не читают"
else
  fail "дерево проектов читается кем угодно:${WORLD_READABLE}"
fi

# Вендоренные бинари ЗАПУСКАЮТСЯ на этом хосте (BKP-F4). Наличия и +x
# недостаточно: sqlite3 из готовой сборки sqlite.org слинкован с glibc их
# сборочной машины и на Debian 12 умирал на каждом вызове, из-за чего агент
# молча копировал живые базы сайтов побайтово вместо VACUUM INTO.
VENDOR_RUN_OK=true
for vb in restic sqlite3; do
  vpath="/usr/local/lib/frostdeploy/${vb}"
  if [[ ! -x "${vpath}" ]]; then
    VENDOR_RUN_OK=false
    continue
  fi
  case "${vb}" in
    restic)  "${vpath}" version  >/dev/null 2>&1 || VENDOR_RUN_OK=false ;;
    sqlite3) "${vpath}" --version >/dev/null 2>&1 || VENDOR_RUN_OK=false ;;
  esac
done
if [[ "${VENDOR_RUN_OK}" == "true" ]]; then
  pass "вендоренные restic и sqlite3 запускаются на этом хосте"
else
  fail "вендоренный restic или sqlite3 не запускается (glibc? битый тарбол?) — бэкапы сайтов будут неполными"
fi

# grep по АКТИВНЫМ строкам: в этом же файле лежит комментарий, объясняющий, почему
# грант убран, и проверка по всему файлу считала бы объяснение за сам грант.
if grep -vE '^[[:space:]]*#|^[[:space:]]*$' "${SUDOERS_FILE}" 2>/dev/null \
   | grep -q '/usr/bin/tee /etc/systemd/system'; then
  fail "sudoers: остался грант 'tee' на юниты (эскалация до root)" crit
else
  pass "sudoers: гранта 'tee' на юниты нет"
fi

# Слушающие сокеты: снаружи допустимы только 22/80/443 (+51820 при WireGuard).
ALLOWED_PORTS=("${SSH_PORT}" 80 443)
if command -v wg >/dev/null 2>&1; then ALLOWED_PORTS+=(51820); fi
UNEXPECTED=""
while read -r port; do
  [[ -z "${port}" ]] && continue
  case " ${ALLOWED_PORTS[*]} " in
    *" ${port} "*) ;;
    *) UNEXPECTED+=" ${port}" ;;
  esac
done < <(ss -tlnH 2>/dev/null | awk '{print $4}' | grep -vE '^(127\.|\[::1\])' \
          | grep -oE '[0-9]+$' | sort -un)
if [[ -z "${UNEXPECTED}" ]]; then
  pass "слушающие сокеты (tcp, не loopback): только ${ALLOWED_PORTS[*]}"
else
  fail "на не-loopback адресах слушают лишние TCP-порты:${UNEXPECTED}"
  echo "         закрой их (ufw не поможет для docker-портов — см. DOCKER-USER)"
fi
UDP_EXTRA="$(ss -ulnH 2>/dev/null | awk '{print $4}' | grep -vE '^(127\.|\[::1\])' \
             | grep -oE '[0-9]+$' | sort -un | tr '\n' ' ' || true)"
if [[ -n "${UDP_EXTRA}" ]]; then
  log_info "UDP на не-loopback (справочно, не FAIL): ${UDP_EXTRA}"
fi

# ─── Метка применённой линии (ROADMAP §6.19) ────────────────────────────────
# Зачем файл. Хост ПАНЕЛИ переутверждает базовую линию на каждом `frostdeploy
# update`; ДОБАВЛЕННЫЙ сервер получает её ровно один раз, на онбординге через
# bootstrap-server.sh, и после этого — ничто. Живьём (157, 07.09.2026) это
# видно так: каталог проекта, созданного до последнего прогона, 0751, а
# созданных позже — 0755. Ретрофит отработал однажды и больше не приходил.
#
# Панель ПОЧИНИТЬ это сама не может и не должна: её sudoers — семь грантов на
# конкретные хелперы и маску `systemctl … fd-*`, права записывать файлы root'ом
# там нет НАМЕРЕННО. Дай его — и захват панели превратится в root на всём
# парке: она сможет подменить сами root-хелперы. Поэтому линию применяет
# человек с root (одна строка онбординга), а панель обязана лишь ЗАМЕТИТЬ
# расхождение и сказать о нём. Для этого ей нужен читаемый маркер — вот он.
#
# 0644, а не 0600: панель ходит на сервер под непривилегированным
# `frostdeploy`, и файл, который она не может прочитать, бесполезен. Секрета
# здесь нет — это номер версии.
write_baseline_stamp() {
  local version='unknown' stamp='/etc/frostdeploy/baseline'
  # Релиз кладёт VERSION рядом со scripts/; на пути онбординга каталог
  # временный и версии там может не быть — тогда честное 'unknown', а дата
  # всё равно даёт сигнал о расхождении.
  if [[ -f "${SCRIPT_DIR}/../VERSION" ]]; then
    version="$(tr -d '[:space:]' < "${SCRIPT_DIR}/../VERSION")"
  fi
  mkdir -p /etc/frostdeploy
  printf 'version=%s\napplied_at=%s\n' "${version}" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "${stamp}"
  chmod 0644 "${stamp}"
  log_ok "метка базовой линии: ${stamp} (version=${version})"
}

echo ""
if [[ ${VERIFY_FAILS} -eq 0 ]]; then
  write_baseline_stamp
  log_ok "базовая линия безопасности применена, все проверки прошли"
  screenshot_autoinstall_run
  exit 0
fi
log_warn "проверок с FAIL: ${VERIFY_FAILS} (из них критичных: ${VERIFY_CRIT})"
if [[ ${VERIFY_CRIT} -gt 0 ]] || [[ "${STRICT}" == "true" ]]; then
  # N5: log_err выходит кодом 1 и сюда не возвращается — screenshot_autoinstall_run
  # ниже НЕ выполнится, и без явной строки это молчание читалось бы как «про
  # съёмщика забыли», а не как «критичный/--strict провал базовой линии —
  # плохой момент тратить ещё 15 минут на необязательный браузер».
  log_warn "съёмщик превью не ставился — сначала почините базовую линию"
  log_err "базовая линия НЕ достигнута — разберись с FAIL выше"
fi
log_info "некритичные FAIL не останавливают провижининг; вернись к ним отдельно"
screenshot_autoinstall_run
exit 0
