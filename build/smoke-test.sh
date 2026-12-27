#!/usr/bin/env bash
# smoke-test.sh <tarball> — untars, boots panel + portal with throwaway env,
# asserts both /health endpoints and the UI static answer. Exit 0 = releasable.
set -euo pipefail

TARBALL="${1:?usage: smoke-test.sh <tarball>}"
WORK="$(mktemp -d)"
DATA="$(mktemp -d)"
cleanup() { kill "${PANEL_PID:-}" "${PORTAL_PID:-}" 2>/dev/null || true; rm -rf "$WORK" "$DATA"; }
trap cleanup EXIT

tar -xzf "$TARBALL" -C "$WORK"
REL="$(echo "$WORK"/frostdeploy-*)"

fail() { echo "✖ $1"; exit 1; }

# ── Vendor binaries (restic, sqlite3) ──
# build/fetch-vendor.sh only ever fetches linux/amd64 binaries, so a tarball
# built locally on macOS for smoke-only purposes (see assemble.sh's
# darwin-arm64 case, "local smoke only, never published") still carries a
# linux ELF here: it has the +x bit but genuinely cannot execute there. So
# presence + executable bit is checked on every platform; actually running
# `restic version` / `sqlite3 --version` is gated to Linux, matching what CI
# runs on.
for bin in restic sqlite3; do
  vpath="$REL/vendor/$bin"
  [[ -f "$vpath" ]] || fail "vendor/$bin missing from tarball -- did build/assemble.sh run after build/fetch-vendor.sh?"
  [[ -x "$vpath" ]] || fail "vendor/$bin is present but not executable"
done
if [[ "$(uname -s)" == "Linux" ]]; then
  "$REL/vendor/restic" version >/dev/null 2>&1 || fail "vendor/restic version failed to run"
  "$REL/vendor/sqlite3" --version >/dev/null 2>&1 || fail "vendor/sqlite3 --version failed to run"
  # BKP-F4: running here proves nothing about the TARGET host — this runner
  # has a newer glibc than Debian 12, which is exactly how a sqlite3 that
  # could not start on a real server passed CI for weeks. What actually
  # travels is the absence of a dynamic loader: a static binary has no glibc
  # version to be too old.
  # Вывод — сначала в переменную, НЕ каналом в `grep -q` (см. `page_has_html`
  # ниже). Здесь гонка опаснее, чем у страниц: при совпадении `grep -q`
  # выходит, `ldd` получает SIGPIPE, `pipefail` делает условие ЛОЖНЫМ — и
  # динамически слинкованный sqlite3 молча прошёл бы проверку. `|| true` —
  # потому что на статическом бинарнике `ldd` штатно выходит ненулём
  # («not a dynamic executable»), а `set -e` уронил бы на этом весь скрипт.
  ldd_out="$(ldd "$REL/vendor/sqlite3" 2>&1 || true)"
  if grep -q "=>" <<<"$ldd_out"; then
    fail "vendor/sqlite3 is dynamically linked — it will break on any host with an older glibc than this builder (BKP-F4)"
  fi
  echo "✔ vendor/sqlite3 is statically linked (runs on any glibc)"
  echo "✔ vendor binaries: restic + sqlite3 run cleanly (linux)"
else
  echo "✔ vendor binaries: present and executable (version check skipped -- not Linux, see comment above)"
fi
wait_health() { # $1 = url
  for _ in $(seq 1 20); do
    if curl -fsS "$1" >/dev/null 2>&1; then return 0; fi
    sleep 0.5
  done
  return 1
}

assert_port_free() { # $1 = port
  if curl -fsS --max-time 1 "http://127.0.0.1:$1/" >/dev/null 2>&1; then
    fail "port $1 is already in use — stale process from a previous run?"
  fi
}
assert_port_free 19000
assert_port_free 19100

# Отдаёт ли адрес HTML-страницу. Тело — СНАЧАЛА целиком в переменную.
#
# Было `curl … | grep -qi '<html'`, и под `set -o pipefail` это гонка:
# `grep -q` выходит на первом совпадении (строка 2 index.html), а curl, если
# тело пришло несколькими кусками, пишет следующий кусок в уже закрытый канал
# и умирает от SIGPIPE МОЛЧА — без строки `curl: (23)` в логе. `pipefail`
# превращает это в провал всей проверки при исправной странице. Именно так
# упал релиз v1.26.1 (21.09.2026): в логе `GET / 200`, следом
# «✖ panel UI static», и ни одной ошибки curl. Тот же коммит локально отдаёт
# 4263 байта HTML, а перезапуск той же сборки без изменений кода проходит.
page_has_html() { # $1 = url
  local body
  body="$(curl -fsS "$1")" || return 1
  grep -qi '<html' <<<"$body"
}

# ── Panel ──
# bash may fork an extra wrapper for a compound-list subshell body, so $!
# would capture the wrapper, not node; `exec` forces the replacement in BOTH
# subshells — do not remove either. Without this, the backgrounded node process
# remains orphaned (reparented to pid 1), still bound to the port.
( cd "$REL" && exec env -i PATH="$PATH" NODE_ENV=production PORT=19000 \
    DATABASE_PATH="$DATA/data.db" BACKUP_DIR="$DATA/backups" \
    ENCRYPTION_KEY="$(openssl rand -hex 32)" SESSION_SECRET="$(openssl rand -hex 32)" \
    FD_ASSET_DIR="$REL" \
    node server.js ) & PANEL_PID=$!
wait_health http://127.0.0.1:19000/health || fail "panel /health"
page_has_html http://127.0.0.1:19000/ || fail "panel UI static"

# ── Portal ──
( cd "$REL/portal" && exec env -i PATH="$PATH" NODE_ENV=production PORT=19100 \
    DATABASE_PATH="$DATA/portal.db" \
    PORTAL_SESSION_SECRET="$(openssl rand -hex 32)" \
    PORTAL_ENCRYPTION_KEY="$(openssl rand -hex 32)" \
    node portal.js ) & PORTAL_PID=$!
wait_health http://127.0.0.1:19100/health || fail "portal /health"
page_has_html http://127.0.0.1:19100/ || fail "portal UI static"

# ── reset-password.js load probe ──
# Interactive (prompts for a password) — we only run it to catch a bundling
# error (unresolved require) that would otherwise surface for the first time
# on a real server. We don't care whether it completes: </dev/null makes
# readline hit EOF right away; the 5s cap guards any node version where it
# lingers instead. No `timeout` builtin on stock macOS bash 3.2, so prefer
# gtimeout/timeout when present and fall back to a background+kill pattern.
RESET_LOG="$DATA/reset-password-probe.log"
if command -v gtimeout >/dev/null 2>&1; then
  ( cd "$REL" && gtimeout 5 env -i PATH="$PATH" DATABASE_PATH="$DATA/data.db" \
      node tools/reset-password.js ) </dev/null >"$RESET_LOG" 2>&1 || true
elif command -v timeout >/dev/null 2>&1; then
  ( cd "$REL" && timeout 5 env -i PATH="$PATH" DATABASE_PATH="$DATA/data.db" \
      node tools/reset-password.js ) </dev/null >"$RESET_LOG" 2>&1 || true
else
  # Same exec trick as the panel/portal launches above: exec forces the
  # subshell to become node itself so $! is node's pid, not a wrapper's.
  ( cd "$REL" && exec env -i PATH="$PATH" DATABASE_PATH="$DATA/data.db" \
      node tools/reset-password.js ) </dev/null >"$RESET_LOG" 2>&1 & RESET_PID=$!
  ( sleep 5; kill "$RESET_PID" 2>/dev/null ) & WATCHER_PID=$!
  wait "$RESET_PID" 2>/dev/null || true
  kill "$WATCHER_PID" 2>/dev/null || true
fi
grep -qE 'Cannot find module|Dynamic require|ReferenceError|SyntaxError|ERR_MODULE_NOT_FOUND' "$RESET_LOG" \
  && fail "reset-password.js bundle: module resolution error -- $(cat "$RESET_LOG")"
echo "✔ reset-password.js loads cleanly"

# ── fd-snapshot.js load probe ──
# Same rationale as the reset-password probe above: catch a bundling error
# before it surfaces on a real server. Unlike reset-password it never reads
# stdin -- with no --out it prints its own usage error and exits 1 right
# away, so no timeout/kill dance is needed here.
SNAPSHOT_LOG="$DATA/fd-snapshot-probe.log"
( cd "$REL" && env -i PATH="$PATH" node tools/fd-snapshot.js ) >"$SNAPSHOT_LOG" 2>&1 || true
grep -qE 'Cannot find module|Dynamic require|ReferenceError|SyntaxError|ERR_MODULE_NOT_FOUND' "$SNAPSHOT_LOG" \
  && fail "fd-snapshot.js bundle: module resolution error -- $(cat "$SNAPSHOT_LOG")"
echo "✔ fd-snapshot.js loads cleanly"

# ── portal/tools/provision.js load probe ──
# Same rationale as the reset-password probe above: catch a bundling error
# (unresolved require/import) before it surfaces on a real server. Run with
# no args: PORTAL_ENCRYPTION_KEY is set so the module-load-time env check
# passes, then requireArg('email') throws a plain (uncaught) Error before
# createDb() is ever reached -- prints a stack trace and exits fast, never
# touches the DB or blocks on stdin. DATABASE_PATH is still set to a
# throwaway path in case that ordering ever changes.
PROVISION_LOG="$DATA/provision-probe.log"
if command -v gtimeout >/dev/null 2>&1; then
  ( cd "$REL/portal" && gtimeout 5 env -i PATH="$PATH" \
      DATABASE_PATH="$DATA/provision-probe.db" PORTAL_ENCRYPTION_KEY="$(openssl rand -hex 32)" \
      node tools/provision.js ) </dev/null >"$PROVISION_LOG" 2>&1 || true
elif command -v timeout >/dev/null 2>&1; then
  ( cd "$REL/portal" && timeout 5 env -i PATH="$PATH" \
      DATABASE_PATH="$DATA/provision-probe.db" PORTAL_ENCRYPTION_KEY="$(openssl rand -hex 32)" \
      node tools/provision.js ) </dev/null >"$PROVISION_LOG" 2>&1 || true
else
  # Same exec trick as the panel/portal launches above: exec forces the
  # subshell to become node itself so $! is node's pid, not a wrapper's.
  ( cd "$REL/portal" && exec env -i PATH="$PATH" \
      DATABASE_PATH="$DATA/provision-probe.db" PORTAL_ENCRYPTION_KEY="$(openssl rand -hex 32)" \
      node tools/provision.js ) </dev/null >"$PROVISION_LOG" 2>&1 & PROVISION_PID=$!
  ( sleep 5; kill "$PROVISION_PID" 2>/dev/null ) & WATCHER_PID=$!
  wait "$PROVISION_PID" 2>/dev/null || true
  kill "$WATCHER_PID" 2>/dev/null || true
fi
grep -qE 'Cannot find module|Dynamic require|ReferenceError|SyntaxError|ERR_MODULE_NOT_FOUND' "$PROVISION_LOG" \
  && fail "portal/tools/provision.js bundle: module resolution error -- $(cat "$PROVISION_LOG")"
echo "✔ portal/tools/provision.js loads cleanly"

echo "✔ smoke test passed: $TARBALL"
