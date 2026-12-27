#!/usr/bin/env bash
#
# Prepare the panel's OWN host as a deploy target (owner mode).
#
# bootstrap-server.sh does this for every REMOTE server, but the panel host was
# never given the same treatment — so a project deployed onto the machine
# running the panel died at the first mkdir: /srv/frostdeploy did not exist, the
# service user could not create it, and ProtectSystem=strict made the whole path
# read-only anyway.
#
# Idempotent, root-only. Called by install.sh and by `frostdeploy update`, so an
# install that predates this heals itself on the next update.
set -euo pipefail

FD_USER="${FD_USER:-frostdeploy}"
BASE_DIR="${FD_BASE_DIR:-/srv/frostdeploy}"
PANEL_ENV_FILE="${PANEL_ENV_FILE:-/opt/frostdeploy/.env}"

# This script ships FLAT inside the release's scripts/ dir (build/assemble.sh
# copies scripts/dist/* and scripts/prepare-host.sh into the SAME staged scripts/
# directory — no nested dist/ subdir survives into the tarball), so fd-portal.service
# and harden-host.sh sit right next to this file at runtime.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

[[ $EUID -eq 0 ]] || { echo "prepare-host: must run as root" >&2; exit 1; }
id "$FD_USER" >/dev/null 2>&1 || { echo "prepare-host: user ${FD_USER} missing" >&2; exit 1; }

# ── PANEL_TRUSTED_PROXIES: heal installs that predate the variable ──────────
# The panel believes X-Forwarded-For only from an explicit PANEL_TRUSTED_PROXIES
# list (the default is empty, deliberately — see middleware/ip-whitelist.ts).
# install.sh adds this line, but `frostdeploy update` never re-runs install.sh, so
# any install created before the line existed silently never gets it.
#
# Two consequences, both observed on the live host:
#   * every login lands in the audit trail as 127.0.0.1, because that IS the
#     socket peer — Caddy. The trail's entire purpose is spotting a foreign IP on
#     a successful login, and it could never show one.
#   * the panel IP allowlist becomes a LOCKOUT. Enable it with your own address
#     and every request still resolves to 127.0.0.1, which is not on the list →
#     403 for the operator, from a feature meant to protect them.
#
# Safe because the panel binds loopback only, so Caddy is the sole possible peer.
# A local process could still forge the header, but that no longer buys a
# brute-force bypass: the login lockout is keyed on the ACCOUNT in SQLite, not
# on the IP.
if [[ -f "${PANEL_ENV_FILE}" ]] && ! grep -q '^PANEL_TRUSTED_PROXIES=' "${PANEL_ENV_FILE}"; then
  printf 'PANEL_TRUSTED_PROXIES=127.0.0.1\n' >> "${PANEL_ENV_FILE}"
  echo "prepare-host: PANEL_TRUSTED_PROXIES=127.0.0.1 добавлен в ${PANEL_ENV_FILE}"
  echo "prepare-host:   (без него журнал входов показывал бы 127.0.0.1 вместо реального IP,"
  echo "prepare-host:    а IP-allowlist запирал бы оператора)"
fi

# A loopback TCP peer proves only "some process on this host", not Caddy: the
# host also runs tenant applications. The panel accepts forwarded client IPs
# only after Caddy proves itself with this per-installation secret. Generation
# is idempotent; the panel startup re-applies its Caddy route before persisting
# the strict-mode marker, so an upgraded IP allowlist cannot lock its owner out.
if [[ -f "${PANEL_ENV_FILE}" ]] && ! grep -q '^PANEL_PROXY_SECRET=' "${PANEL_ENV_FILE}"; then
  printf 'PANEL_PROXY_SECRET=%s\n' "$(openssl rand -hex 32)" >> "${PANEL_ENV_FILE}"
  echo "prepare-host: PANEL_PROXY_SECRET добавлен в ${PANEL_ENV_FILE}"
fi

# Setup is an unauthenticated owner-creation endpoint. A loopback peer is not
# an identity because tenant workloads share the panel host, so every install
# (including an incomplete legacy install healed by `frostdeploy update`) gets
# an operator-held 256-bit bootstrap capability.
if [[ -f "${PANEL_ENV_FILE}" ]] && ! grep -q '^SETUP_TOKEN=' "${PANEL_ENV_FILE}"; then
  printf 'SETUP_TOKEN=%s\n' "$(openssl rand -hex 32)" >> "${PANEL_ENV_FILE}"
  echo "prepare-host: SETUP_TOKEN добавлен в ${PANEL_ENV_FILE}"
fi

# ── Journal read access ─────────────────────────────────────────────────────
# The panel's Logs tab runs `journalctl -u fd-<project>` as this unprivileged
# user. Without membership in systemd-journal it can only see its OWN messages
# ("No journal files were opened due to insufficient permissions"), so every
# project's Logs tab returned "Failed to retrieve logs". Idempotent; the
# supplementary group is picked up when the panel service restarts (which the
# installer / `frostdeploy update` does right after calling this script).
if getent group systemd-journal >/dev/null 2>&1; then
  usermod -aG systemd-journal "$FD_USER"
fi

# ── Deploy root ─────────────────────────────────────────────────────────────
# 755, not 700: Caddy runs as its own user and has to read the static files it
# serves out of every project's current/ release.
install -d -m 755 -o "$FD_USER" -g "$FD_USER" "$BASE_DIR"

# ── Python: venv + pip для сервисов с runtime: "python" ─────────────────────
# Тот же набор, что bootstrap-server.sh ставит каждому УПРАВЛЯЕМОМУ серверу
# одной строкой с остальной базой. Хост панели её никогда не получал — ровно
# тот класс расхождения между двумя входами подготовки, из-за которого уже
# уезжали fd-mtls и шесть файлов бэкапов (PLT-F21).
#
# Debian и Ubuntu ставят `python3` БЕЗ `ensurepip` — он в отдельном пакете
# python3-venv. Пока проектов на питоне нет, дыры не видно вовсе; она
# открывается на первом же таком деплое, причём поздно: репозиторий уже
# склонирован, сборка идёт, и падает `python3 -m venv .venv` в середине.
# Поймано на живом переезде FNO (сайт + телеграм-бот одним релизом).
#
# Проверка дешевле установки, поэтому apt зовём, только если модуля правда
# нет: `ensurepip --version` ничего не устанавливает (см. pipeline/python.ts).
# Неудача apt не роняет подготовку хоста — панель и node-проекты от этого не
# зависят, а python-деплой упрётся в свой preflight с внятным текстом.
if ! python3 -Im ensurepip --version >/dev/null 2>&1; then
  echo "prepare-host: ставлю python3-venv + python3-pip (нужны для runtime: python)"
  if apt-get install -y -qq python3-venv python3-pip >/dev/null 2>&1 ||
    { apt-get update -qq >/dev/null 2>&1 &&
      apt-get install -y -qq python3-venv python3-pip >/dev/null 2>&1; }; then
    echo "prepare-host:   готово"
  else
    echo "prepare-host:   НЕ УДАЛОСЬ — сервисы с runtime: python не соберутся," >&2
    echo "prepare-host:   почините вручную: apt install python3-venv python3-pip" >&2
  fi
fi

# ── Client-portal data dir ──────────────────────────────────────────────────
# The panel activates the CMS portal from its UI: it writes portal.env here
# WITHOUT sudo, so the dir must pre-exist and belong to the panel user.
PORTAL_DATA_DIR="/var/lib/frostdeploy-portal"
install -d -m 750 -o "$FD_USER" -g "$FD_USER" "$PORTAL_DATA_DIR"

# ── Traverse-бит для съёмщика превью (ROADMAP §3.12) ────────────────────────
# Браузер по контракту (packages/shared/src/constants/screenshot.ts) лежит в
# /var/lib/frostdeploy/chrome, а сам /var/lib/frostdeploy — 0750
# frostdeploy:frostdeploy. Юзер fd-screenshot в группе панели НЕ состоит и не
# должен (там data.db с приватными SSH-ключами всего парка, 0640 по группе),
# поэтому дойти до собственного бинарника он может только по `o+x` на
# родителе. Бит ставит `fd-screenshot-setup --install` — но `install.sh` при
# ПОВТОРНОЙ установке делает `install -d -m 750` по этому же пути и молча его
# снимает, после чего превью перестают сниматься без единой ошибки в логе.
# Поэтому чиним здесь: prepare-host зовётся и установщиком, и каждым
# `frostdeploy update`. Условие — по наличию каталогов СЪЁМЩИКА, чтобы на
# хостах без него лишних битов не появлялось.
#
# Условие было `-d /var/lib/frostdeploy/chrome`, и это оказалось НЕ ТЕМ
# признаком — поймано первым же живым прогоном 0.14.0. Каталог `chrome/`
# существует только когда браузер СКАЧАН (ветка Ubuntu); на Debian его ставит
# apt в `/usr/bin/chromium`, и каталога нет вовсе. То есть ровно на том пути,
# который у нас основной, самолечение не срабатывало — а бит нужен не только
# ради браузера: через `/var/lib/frostdeploy` лежит дорога и к каталогам
# обмена заданиями, без которых съёмщик не видит НИ ОДНОГО задания и отвечает
# «нет задания» на каждое. Проверять надо съёмщика, а не способ его установки.
if [[ -d /var/lib/frostdeploy/screenshots || -d /var/lib/frostdeploy/chrome ]]; then
  chmod o+x /var/lib/frostdeploy
fi

# ── Heal: legacy frostdeploy-portal.service → fd-portal.service ─────────────
# Pre-rename installs used a unit name outside the fd-* sudoers whitelist and
# kept portal.env inside /opt. Migrate once, idempotently.
if [[ -f /etc/systemd/system/frostdeploy-portal.service ]]; then
  systemctl stop frostdeploy-portal 2>/dev/null || true
  systemctl disable frostdeploy-portal 2>/dev/null || true
  rm -f /etc/systemd/system/frostdeploy-portal.service
  if [[ -f /opt/frostdeploy/portal.env && ! -f "${PORTAL_DATA_DIR}/portal.env" ]]; then
    mv /opt/frostdeploy/portal.env "${PORTAL_DATA_DIR}/portal.env"
    chown "$FD_USER:$FD_USER" "${PORTAL_DATA_DIR}/portal.env"
    chmod 600 "${PORTAL_DATA_DIR}/portal.env"
  fi
  # Legacy plaintext secrets must never linger under /opt: it's world-readable
  # by any release/rollback tooling that walks that tree, unlike the new
  # /var/lib/frostdeploy-portal location. Unconditional — covers both the
  # "moved" case above and the case where a stale copy was left behind
  # because the destination already existed.
  rm -f /opt/frostdeploy/portal.env
  # SCRIPT_DIR is computed at the top (flat release layout — see the note there).
  if [[ -f "${SCRIPT_DIR}/fd-portal.service" ]]; then
    install -m 644 "${SCRIPT_DIR}/fd-portal.service" /etc/systemd/system/fd-portal.service
  fi
  systemctl daemon-reload
  if [[ -f "${PORTAL_DATA_DIR}/portal.env" && -f /etc/systemd/system/fd-portal.service ]]; then
    systemctl enable fd-portal --quiet || true
    systemctl restart fd-portal || true
  fi
fi

# Wave 2: the old CLI portal install left "ufw allow 9100" behind and the
# portal itself now binds 127.0.0.1 — close the leftover hole if present.
# Runs unconditionally on every call (idempotent) to clean up leftover rules on
# hosts where legacy-unit migration already occurred.
if command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q "^Status: active"; then
  ufw status | grep -q "9100" && ufw delete allow 9100 >/dev/null 2>&1 || true
fi

# ── Security baseline ───────────────────────────────────────────────────────
# THE structural bug this section fixes (audit §4): bootstrap-server.sh only ever
# ran against managed TARGET servers, and this script — the one that prepares the
# CONTROL PLANE — applied none of the baseline. Result: the machine holding
# ENCRYPTION_KEY and every managed server's SSH key was the least hardened box in
# the fleet (no 90-frostdeploy.conf, password auth on, no fail2ban, no automatic
# security updates, ufw default policy untouched).
#
# harden-host.sh is now the single source of that baseline and it ALSO writes
# /etc/sudoers.d/frostdeploy — the whitelist that used to be duplicated here and
# in bootstrap-server.sh, and drifted out of sync with the code in both copies
# (audit C-3: `useradd fd-app-*` whitelisted while the pipeline creates `fd-*`;
# `chgrp`/`chmod`/`userdel` not whitelisted at all, so per-site isolation silently
# never worked). One file, two callers, no drift.
#
# Runs on every `frostdeploy update` too, so an install that predates the baseline
# heals itself. Idempotent: a re-run reports what is already in order.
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

# Everything is staged into a root-owned 700 directory first, even when it is
# already sitting next to this file. Reason: install.sh does
# `chown -R frostdeploy /opt/frostdeploy`, so the release's own scripts/ dir is
# owned by the UNPRIVILEGED panel user — and harden-host.sh (correctly) refuses to
# overwrite an installed root helper from a non-root-owned source. Re-asserting
# root ownership on a private copy is what makes the legitimate update path work.
#
# To be explicit about what this is NOT: it is not a security guarantee. This very
# script is read out of that same frostdeploy-owned tree and run as root, so the
# trust boundary is already crossed upstream. The actual fix for that is a signed
# release tarball verified before extraction (audit C-5), which is separate work.
HARDEN_TMP="$(mktemp -d /tmp/fd-baseline.XXXXXX)"
cleanup_harden() { [[ -n "${HARDEN_TMP:-}" ]] && rm -rf "${HARDEN_TMP}"; return 0; }
trap cleanup_harden EXIT
chown root:root "${HARDEN_TMP}"
chmod 700 "${HARDEN_TMP}"

HARDEN_SH=""
staged_ok=true
# This staging list is the ONLY way a helper reaches a host: harden-host.sh runs
# from the staged directory, so a file missing here is invisible to it however
# faithfully it sits in the release tarball. fd-mtls was omitted at first and
# would therefore never have been installed on ANY new server — only on hosts
# where it happened to be copied by hand.
#
# Split into required and optional deliberately. A missing REQUIRED file must
# abort the baseline (deploys would break without the validating helpers), but a
# missing fd-mtls must not: mTLS is opt-in, and skipping the whole baseline —
# sshd, ufw, fail2ban — over an optional tool would trade a real hardening for a
# feature the operator may never enable.
stage_one() { # $1 = name; returns 0 when staged
  local f="$1"
  if [[ -f "${SCRIPT_DIR}/${f}" ]]; then
    install -o root -g root -m 700 "${SCRIPT_DIR}/${f}" "${HARDEN_TMP}/${f}"
    return 0
  fi
  # Releases cut before a file was staged into the tarball's scripts/ dir don't
  # ship it. Fetch over the same repo + TLS channel that delivered the release
  # itself rather than silently skipping the baseline.
  if [[ -n "${FD_SCRIPTS_URL}" ]] \
    && curl -fsSL "${FD_SCRIPTS_URL}/${f}" -o "${HARDEN_TMP}/${f}" 2>/dev/null; then
    chown root:root "${HARDEN_TMP}/${f}"
    chmod 700 "${HARDEN_TMP}/${f}"
    return 0
  fi
  rm -f "${HARDEN_TMP}/${f}"
  return 1
}

for f in harden-host.sh fd-install-unit fd-create-user fd-systemctl fd-run-build; do
  stage_one "${f}" || {
    staged_ok=false
    echo "prepare-host: не удалось получить ${f} (нет рядом и не скачался)" >&2
  }
done

# Optional: absence costs mTLS, not the baseline.
stage_one fd-mtls || echo "prepare-host: fd-mtls недоступен — mTLS для панели придётся настраивать вручную" >&2

# Backup subsystem: the agent, its root helper and the three units. Optional by
# the same rule as fd-mtls — a missing unit file must not cost the host its
# sshd/ufw/fail2ban baseline. They are text files in the repo, so stage_one's
# curl fallback can still fetch them on a release cut before they existed.
for f in "fd-backup" "fd-backup-config" "fd-restore-apply" "fd-backup@.service" "fd-backup@.timer" "fd-backup-alert@.service"; do
  stage_one "${f}" || echo "prepare-host: ${f} недоступен — бэкапы на этом хосте не поедут" >&2
done

# fd-db — управляемый PostgreSQL (задача П6). Тоже опциональный: без него
# кнопка «Создать PostgreSQL» в панели просто не сработает, а sshd/ufw/fail2ban
# базовой линии это стоить не должно. Прецедент обратного — fd-mtls, который
# однажды не попал в этот список и не поехал бы ни на один хост.
stage_one "fd-db" || echo "prepare-host: fd-db недоступен — управляемый PostgreSQL с панели не поедет" >&2

# Съёмщик превью (ROADMAP §3.12). Три текстовых файла, ни одного бинарника:
# сам браузер в тарбол не едет и качается отдельной командой владельца
# (`fd-screenshot-setup --install`). Опциональные по тому же правилу, что
# fd-mtls и бэкапы: отсутствие превью не должно стоить хосту базовой линии.
for f in "fd-screenshot-setup" "fd-screenshot-run" "fd-screenshot@.service"; do
  stage_one "${f}" || echo "prepare-host: ${f} недоступен — превью сайтов сниматься не будут" >&2
done

# Юнит самообновления панели (спека 2026-09-07). Опционален по тому же
# правилу: без него кнопка «Обновить» в панели скажет «обновите вручную», а
# базовой линии это стоить не должно. harden-host.sh ставит его только с
# --panel-host — то есть ровно здесь. Один файл — без цикла (SC2043: цикл на
# единственном элементе шумит зря), как fd-db выше.
stage_one "fd-selfupdate.service" \
  || echo "prepare-host: fd-selfupdate.service недоступен — обновление панели из интерфейса не заработает" >&2

# Vendored binaries: restic and the sqlite3 CLI. These live in the SIGNED
# TARBALL (build/vendor-pins.sh pins the versions and SHA256; CI downloads and
# verifies them), one directory up from the release's scripts/. There is no
# curl fallback on purpose — a binary that runs as part of the backup path must
# come from the signed release and from nowhere else. harden-host.sh finds them
# by name in the staging directory, like every other asset.
for f in restic sqlite3; do
  if [[ -x "${SCRIPT_DIR}/../vendor/${f}" ]]; then
    install -o root -g root -m 755 "${SCRIPT_DIR}/../vendor/${f}" "${HARDEN_TMP}/${f}"
  else
    echo "prepare-host: vendor/${f} нет в релизе — агент бэкапа не запустится" >&2
  fi
done
[[ "${staged_ok}" == "true" ]] && HARDEN_SH="${HARDEN_TMP}/harden-host.sh"

if [[ -n "${HARDEN_SH}" ]]; then
  # --no-revert-timer: this runs from install.sh / `frostdeploy update`, i.e.
  # unattended, and nobody would be there to cancel a 5-minute sshd auto-revert
  # — it would just silently undo the hardening. The panel host is also the box
  # the operator is already logged into by key, so the lockout risk is lower.
  #
  # The verification gate's exit code is reported LOUDLY but does not abort:
  # prepare-host runs in the middle of `frostdeploy update`, and aborting there
  # leaves a half-updated panel. Refusing to ship a release that carries security
  # fixes because the host has a pre-existing critical finding gets the trade-off
  # backwards — the FAIL lines are printed either way, and a caller that wants a
  # hard stop can run `harden-host.sh --strict` directly.
  # --panel-host: this call IS the panel host by definition (prepare-host.sh
  # only ever prepares the machine the panel runs on — bootstrap-server.sh is
  # the one that targets managed servers and does NOT pass this flag). It's
  # the sole signal section 9 (screenshot_autoinstall_run, at the very end of
  # harden-host.sh, after its verification gate) uses to decide whether to
  # install the preview screenshot browser itself (ROADMAP §3.12, owner
  # decision 2026-09-06).
  if bash "${HARDEN_SH}" --user "$FD_USER" --base-dir "$BASE_DIR" --no-revert-timer --panel-host; then
    echo "prepare-host: security baseline applied (harden-host.sh)"
  else
    harden_rc=$?
    # N3: rc=130 (SIGINT) is a distinct, honest outcome from harden-host.sh's
    # OWN screenshot-autoinstall block (section 9, runs after the baseline
    # and its verification gate) — the operator hit Ctrl-C while the browser
    # was downloading, NOT a critical baseline failure. Reporting it as one
    # would be a lie: everything up to and including verification already
    # ran and passed by the time that exit code could happen.
    if [[ "${harden_rc}" -eq 130 ]]; then
      echo "" >&2
      echo "prepare-host: harden-host.sh прервано оператором (Ctrl-C) на автоустановке браузера" >&2
      echo "prepare-host: съёмщика превью — базовая линия безопасности уже была применена." >&2
      echo "prepare-host:   доустанови вручную при желании: sudo fd-screenshot-setup --install" >&2
      echo "" >&2
    else
      echo "" >&2
      echo "prepare-host: !!! harden-host.sh сообщил о КРИТИЧНЫХ проблемах (см. FAIL выше)." >&2
      echo "prepare-host: !!! установка/обновление продолжается, но хост НЕ соответствует" >&2
      echo "prepare-host: !!! базовой линии. Разберись сейчас:" >&2
      echo "prepare-host: !!!   bash ${SCRIPT_DIR}/harden-host.sh --user ${FD_USER} --dry-run" >&2
      echo "" >&2
    fi
  fi
else
  echo "prepare-host: harden-host.sh недоступен (нет рядом и не скачался) — базовая линия НЕ применена" >&2
  echo "prepare-host: запусти вручную: bash scripts/harden-host.sh --user ${FD_USER}" >&2
  exit 1
fi

echo "prepare-host: ${BASE_DIR}, sudoers whitelist and security baseline ready"
