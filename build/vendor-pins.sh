# Vendor pins for third-party binaries baked into the release tarball
# (build/vendor/{restic,sqlite3}). KEEP IN SYNC with docs/map/release-dist.md
# ("vendor pins" row) — see docs/map/release-dist.md's own "KEEP IN SYNC"
# invariant family for why this file, not a comment, is the source of truth.
#
# Sourced (not executed) by:
#   - build/fetch-vendor.sh  — downloads + verifies these exact bytes.
#   - scripts/__tests__/vendor-pins.test.ts — wiring test (hex format, all
#     four required variables present).
# build/assemble.sh does NOT source this file: it only checks that
# build/vendor/{restic,sqlite3} already exist (see its own comment for why —
# assemble must never reach the network).
#
# Bumping a pin: download the new release by hand, verify its GPG signature
# (restic) yourself, update VERSION + the hash below, and note in the commit
# message which URL you took the hash from. CI only re-checks the hash
# against these pins — it does not verify GPG signatures.
#
# ── Директивы shellcheck (ROADMAP §3.36) ─────────────────────────────────
# Файл СОРСЯТ, а не запускают, поэтому shebang'а у него нет и быть не должно:
# он объявил бы исполняемый скрипт там, где его нет. Без shebang'а линтер не
# знает диалекта (SC2148) — говорим ему явно. Область линтера — `scripts/**`
# и `build/**` (шаг `Shellcheck` в .github/workflows/release.yml); до этих
# двух строк расширить её было нельзя.
# shellcheck shell=bash
# SC2034: «переменная не используется» — здесь это НОРМА по построению.
# Все пять пинов читает тот, кто файл засорсил (build/fetch-vendor.sh и
# scripts/__tests__/vendor-pins.test.ts); внутри самого фрагмента
# потребителей нет и не должно быть. Гасим точечно и здесь, а не порогом
# severity в workflow — см. release-dist.md инвариант 11.
# shellcheck disable=SC2034
set -u

# ── restic ───────────────────────────────────────────────────────────────
# Source: GitHub Releases, https://github.com/restic/restic/releases
# Asset:  restic_<version>_linux_amd64.bz2 (single bzip2-compressed binary)
# Hash:   SHA256, taken from the release's own SHA256SUMS file (GPG-signed
#         via SHA256SUMS.asc — verified by hand when the pin is bumped).
# Checked 2026-08-15 against:
#   https://github.com/restic/restic/releases/download/v0.19.1/SHA256SUMS
#   (line: "f415415624dcc452f2a02b8c33641791a8c6d6d3b65bbb3543fcf9a25151585c  restic_0.19.1_linux_amd64.bz2")
#
# GPG VERIFIED 2026-08-15: SHA256SUMS.asc for v0.19.1 checks out against the
# restic release-signing key published at https://restic.net/gpg-key-alex.asc
#   Fingerprint: CF8F 18F2 8445 7597 3F79 D4E1 91A6 868B D3F7 A907
#   Result:      "Good signature from ... <alexander@bumpern.de>"
# The SHA256SUMS line for restic_0.19.1_linux_amd64.bz2 covered by that
# signature is exactly the RESTIC_SHA256_AMD64 value pinned below.
# To repeat this on the next bump:
#   curl -fsSLO https://github.com/restic/restic/releases/download/v<NEW>/SHA256SUMS
#   curl -fsSLO https://github.com/restic/restic/releases/download/v<NEW>/SHA256SUMS.asc
#   curl -fsSL https://restic.net/gpg-key-alex.asc | gpg --import
#   gpg --verify SHA256SUMS.asc SHA256SUMS   # must say "Good signature"
#   grep _linux_amd64.bz2 SHA256SUMS         # this line -> RESTIC_SHA256_AMD64 below
RESTIC_VERSION="0.19.1"
RESTIC_SHA256_AMD64="f415415624dcc452f2a02b8c33641791a8c6d6d3b65bbb3543fcf9a25151585c"
# arm64: no FrostDeploy client host runs arm64 yet (build/assemble.sh only
# ever produces a linux-x64 tarball for publication — see its PLATFORM case).
# Field intentionally left unpinned: TODO — pin RESTIC_SHA256_ARM64 the day a
# real arm64 client host shows up; do not invent a value speculatively.

# ── sqlite3 CLI ──────────────────────────────────────────────────────────
# Source: https://sqlite.org/download.html
# Asset:  sqlite-amalgamation-<version-code>.zip, at
#         https://sqlite.org/<year>/sqlite-amalgamation-<version-code>.zip
#         (СОБИРАЕТСЯ статически из исходников — см. build/fetch-vendor.sh и
#          комментарий к SQLITE_AMALGAMATION_SHA3 ниже)
# sqlite.org's own download.html publishes SHA3-256 only (see its
# "PRODUCT,VERSION,RELATIVE-URL,SIZE-IN-BYTES,SHA3-HASH" table) — NOT SHA256.
# Verify with `openssl dgst -sha3-256`, not sha256sum.
# Checked 2026-08-15 against:
#   https://sqlite.org/download.html
#   (row: "PRODUCT,3.53.4,2026/sqlite-amalgamation-3530400.zip,2946650,
#          628a44cfe82c66aed1ccbbe85a562d2e33ebe64b3288981ed76285612227934e")
SQLITE_VERSION="3.53.4"
# BKP-F4 (живой прогон 2026-08-16): раньше вендорился ГОТОВЫЙ бинарь из
# sqlite-tools-linux-x64. Он динамически слинкован с glibc сборочной машины
# sqlite.org (GLIBC_2.38) и НЕ ЗАПУСКАЕТСЯ на Debian 12 (glibc 2.36) — то
# есть на нашей же целевой ОС. CI этого не видел: ubuntu-latest даёт 2.39,
# и smoke-тест `sqlite3 --version` там проходил. Теперь вместо готового
# бинаря берётся ОФИЦИАЛЬНАЯ АМАЛЬГАМАЦИЯ и собирается СТАТИЧЕСКИ (см.
# build/fetch-vendor.sh): у статического бинаря зависимости от glibc нет
# вовсе, он одинаково работает на любом Linux — и цепочка поставки не
# меняется (тот же sqlite.org, тот же пин SHA3-256, тот же подписанный
# тарбол).
SQLITE_AMALGAMATION_SHA3="628a44cfe82c66aed1ccbbe85a562d2e33ebe64b3288981ed76285612227934e"
# The "3530400" filename segment is sqlite's own numeric encoding of
# SQLITE_VERSION (X*1000000 + Y*10000 + Z*100 + patch), computed by
# build/fetch-vendor.sh's sqlite_version_code(). SQLITE_YEAR is the
# directory sqlite.org happened to file this release under — not derivable
# from the version number, so it is pinned here explicitly.
SQLITE_YEAR="2026"
