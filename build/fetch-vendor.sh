#!/usr/bin/env bash
# fetch-vendor.sh — downloads restic + the sqlite3 CLI, verifies each
# against the pins in build/vendor-pins.sh, and stages the ready-to-ship
# binaries at build/vendor/{restic,sqlite3}.
#
# Called ONLY from CI (.github/workflows/release.yml, before assemble.sh) or
# by hand on a developer machine (e.g. to smoke-test a pin bump or to build
# a tarball locally). build/assemble.sh never calls this itself and never
# reaches the network — see its own comment: an offline/misconfigured build
# machine must fail loudly ("run build/fetch-vendor.sh first"), not silently
# ship whatever binary happened to be lying around.
#
# On a checksum mismatch: fail with a clear message and leave NOTHING at the
# destination path — a corrupted or tampered download must never look like a
# successful, cached fetch to a later run.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=build/vendor-pins.sh
source "${ROOT}/build/vendor-pins.sh"

VENDOR_DIR="${ROOT}/build/vendor"
mkdir -p "${VENDOR_DIR}"

fail() {
  echo "✖ $1" >&2
  exit 1
}

# Fail-closed on a partial re-run: wipe BOTH target binaries up front, before
# any download is attempted. Without this, a re-run that fails on (say) the
# sqlite3 step -- after already refreshing restic -- would leave the OLD
# sqlite3 from a previous successful run sitting there untouched. assemble.sh
# only checks presence + executable bit, not currency, so it would happily
# ship a binary that no longer matches vendor-pins.sh. After this line,
# either both binaries end up freshly verified, or neither does.
rm -f "${VENDOR_DIR}/restic" "${VENDOR_DIR}/sqlite3"

# openssl on stock macOS (/usr/bin/openssl) is LibreSSL, which does not
# implement -sha3-256 at all: it dies on an unrecognized flag with a raw
# `usage: dgst ...` dump, no digest, no useful diagnosis. Downstream that
# turns into a nonsensical "expected X, got <empty>" checksum-mismatch
# report that looks exactly like a corrupted download. Probe support for
# every algo we're about to use BEFORE downloading anything, and fail with
# an actionable message if it's missing -- CI (ubuntu-latest) ships a real
# OpenSSL, so this only ever bites a local macOS run.
check_openssl_digest_support() {
  local algo="$1"
  if ! printf '' | openssl dgst "-${algo}" >/dev/null 2>&1; then
    fail "this openssl does not support -${algo} (openssl version: $(openssl version 2>&1)). Stock macOS ships LibreSSL at /usr/bin/openssl, which lacks sha3-256 -- install a real OpenSSL (brew install openssl@3) and make sure it comes before /usr/bin in PATH, or run this in CI (ubuntu-latest ships a real OpenSSL)."
  fi
}
check_openssl_digest_support sha256
check_openssl_digest_support sha3-256

# Converts sqlite's dotted version ("3.53.4") into the numeric code
# ("3530400") sqlite.org uses in its tools-zip filename: X*1e6 + Y*1e4 +
# Z*1e2 + W (W defaults to 0 when the version has only three components).
sqlite_version_code() {
  local IFS=.
  # shellcheck disable=SC2206 # word-splitting on IFS=. is the point here
  local parts=($1)
  printf '%d%02d%02d%02d' "${parts[0]:-0}" "${parts[1]:-0}" "${parts[2]:-0}" "${parts[3]:-0}"
}

# $1 = url, $2 = destination path, $3 = expected hash, $4 = openssl dgst algo
# (e.g. "sha256" or "sha3-256"). Downloads to a sibling ".download" tmp file
# first; only moves it to $2 once the hash checks out, so a mismatch or an
# interrupted download never leaves anything at the destination.
download_and_verify() {
  local url="$1" dest="$2" expected="$3" algo="$4"
  local tmp="${dest}.download"
  rm -f "${tmp}"
  echo "→ downloading ${url}"
  if ! curl -fsSL -o "${tmp}" "${url}"; then
    rm -f "${tmp}"
    fail "download failed: ${url}"
  fi
  # Explicit return-code check (not just relying on `set -e` through the
  # pipe): algo support was already probed up front, but this still keeps
  # any other openssl failure (bad file, odd environment) from being
  # misread as a checksum mismatch against an empty string.
  local actual
  if ! actual="$(openssl dgst "-${algo}" "${tmp}" 2>&1 | awk '{print $NF}')"; then
    rm -f "${tmp}"
    fail "openssl dgst -${algo} failed on $(basename "${tmp}") -- output: ${actual}"
  fi
  if [[ "${actual}" != "${expected}" ]]; then
    rm -f "${tmp}"
    fail "checksum mismatch (${algo}) for $(basename "${dest}"): expected ${expected}, got ${actual} -- refusing to stage a corrupted or tampered download from ${url}"
  fi
  mv "${tmp}" "${dest}"
  echo "✔ verified $(basename "${dest}") (${algo}=${actual})"
}

# ── restic ───────────────────────────────────────────────────────────────
RESTIC_ARCHIVE="${VENDOR_DIR}/restic_${RESTIC_VERSION}_linux_amd64.bz2"
RESTIC_URL="https://github.com/restic/restic/releases/download/v${RESTIC_VERSION}/restic_${RESTIC_VERSION}_linux_amd64.bz2"
download_and_verify "${RESTIC_URL}" "${RESTIC_ARCHIVE}" "${RESTIC_SHA256_AMD64}" sha256
# build/vendor/restic was already wiped up front (fail-closed re-run, above);
# bzip2 -dk and the mv below write it fresh -- no need to rm here too.
bzip2 -dk "${RESTIC_ARCHIVE}"
mv "${VENDOR_DIR}/restic_${RESTIC_VERSION}_linux_amd64" "${VENDOR_DIR}/restic"
chmod +x "${VENDOR_DIR}/restic"
rm -f "${RESTIC_ARCHIVE}"
echo "✔ staged ${VENDOR_DIR}/restic"

# ── sqlite3 CLI (compiled STATICALLY from the official amalgamation) ─────
#
# BKP-F4, found on the live run 2026-08-16: sqlite.org's prebuilt
# sqlite-tools-linux-x64 binary is dynamically linked against the glibc of
# THEIR build machine (GLIBC_2.38) and therefore does not run on Debian 12
# (glibc 2.36) -- our own target OS. CI never caught it because
# ubuntu-latest ships glibc 2.39, where `sqlite3 --version` runs fine.
#
# The agent uses this binary for every site database (`VACUUM INTO`), so on
# a real Debian host every snapshot silently fell back to a raw copy of a
# live database -- exactly the "database disk image is malformed" case spec
# §9.1 measured -- while the run still reported success.
#
# Building the amalgamation ourselves with -static removes the glibc
# coupling entirely: the result runs on any Linux, old or new. The supply
# chain is unchanged -- same sqlite.org source, same pinned SHA3-256, same
# signed release tarball.
SQLITE_CODE="$(sqlite_version_code "${SQLITE_VERSION}")"
SQLITE_ARCHIVE="${VENDOR_DIR}/sqlite-amalgamation-${SQLITE_CODE}.zip"
SQLITE_URL="https://sqlite.org/${SQLITE_YEAR}/sqlite-amalgamation-${SQLITE_CODE}.zip"
download_and_verify "${SQLITE_URL}" "${SQLITE_ARCHIVE}" "${SQLITE_AMALGAMATION_SHA3}" sha3-256

SQLITE_SRC="${VENDOR_DIR}/sqlite-src"
rm -rf "${SQLITE_SRC}"
mkdir -p "${SQLITE_SRC}"
unzip -o -j "${SQLITE_ARCHIVE}" -d "${SQLITE_SRC}" >/dev/null
rm -f "${SQLITE_ARCHIVE}"

if [[ "$(uname -s)" != "Linux" ]]; then
  # A macOS toolchain cannot produce the Linux binary the tarball ships, and
  # Apple does not support fully static linking at all. Fail loudly rather
  # than stage something that would look shippable: releases are cut in CI
  # (Linux), and that is the only place this binary may come from.
  rm -rf "${SQLITE_SRC}"
  fail "sqlite3 is compiled from source for the Linux target -- run this on Linux (or let CI do it: .github/workflows/release.yml)."
fi

command -v cc >/dev/null 2>&1 || fail "no C compiler (cc) found -- needed to build the static sqlite3"
echo "→ compiling sqlite3 ${SQLITE_VERSION} statically"
# THREADSAFE=0: the CLI is single-threaded, and dropping it also drops the
# libpthread dependency. The feature set is deliberately minimal -- the agent
# only ever runs VACUUM INTO and a few PRAGMAs.
if ! cc -Os -static   -DSQLITE_THREADSAFE=0   -DSQLITE_OMIT_LOAD_EXTENSION   -DSQLITE_ENABLE_DBSTAT_VTAB   -o "${VENDOR_DIR}/sqlite3"   "${SQLITE_SRC}/shell.c" "${SQLITE_SRC}/sqlite3.c" -lm; then
  rm -rf "${SQLITE_SRC}" "${VENDOR_DIR}/sqlite3"
  fail "static compilation of sqlite3 failed"
fi
rm -rf "${SQLITE_SRC}"
chmod +x "${VENDOR_DIR}/sqlite3"

# Prove the property this whole change exists for: no dynamic loader, no
# glibc version symbols, nothing to be too old on the target host.
if ldd "${VENDOR_DIR}/sqlite3" 2>&1 | grep -qv "not a dynamic executable"; then
  if ldd "${VENDOR_DIR}/sqlite3" 2>&1 | grep -q "=>"; then
    rm -f "${VENDOR_DIR}/sqlite3"
    fail "sqlite3 came out dynamically linked -- it would break on any host with an older glibc than this builder (BKP-F4)"
  fi
fi
"${VENDOR_DIR}/sqlite3" --version >/dev/null || fail "compiled sqlite3 does not run"
echo "✔ staged ${VENDOR_DIR}/sqlite3 (static, $("${VENDOR_DIR}/sqlite3" --version | awk '{print $1}'))"

echo "✔ vendor binaries ready in ${VENDOR_DIR}"
