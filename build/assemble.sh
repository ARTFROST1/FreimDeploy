#!/usr/bin/env bash
# assemble.sh <version> — packs dist/bundle + static + native deps into
# dist/frostdeploy-<version>-<platform>.tar.gz
set -euo pipefail

VERSION="${1:?usage: assemble.sh <version>}"
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)  PLATFORM=linux-x64 ;;
  Darwin-arm64)  PLATFORM=darwin-arm64 ;;  # local smoke only, never published
  # The message names what was actually seen and what would have worked --
  # "unsupported platform" alone left you guessing which half was wrong.
  *) echo "unsupported build host: $(uname -s)-$(uname -m). Release tarballs are built on Linux-x86_64; Darwin-arm64 works for a local smoke test only." >&2; exit 1 ;;
esac

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# rename-frozen: the directory name inside the tarball is `frostdeploy-<version>`
# and must stay that way. The CLI already installed on live hosts unpacks and then
# does `mv releases/frostdeploy-<v>`; rename this and that CLI finds nothing —
# the update dies between "unpacked" and "switched", with no automatic rollback.
STAGE="${ROOT}/dist/stage/frostdeploy-${VERSION}"
rm -rf "${ROOT}/dist/stage"
mkdir -p "${STAGE}"

# 1. Bundles (Task 4 must have run)
cp "${ROOT}/dist/bundle/server.js" "${STAGE}/server.js"
mkdir -p "${STAGE}/tools" "${STAGE}/portal" "${STAGE}/portal/tools"
# Whole directories, not a list of file names. The list version silently dropped
# tools/reencrypt.js: bundle.mjs built it, the CLI grew a `frostdeploy reencrypt`
# subcommand that appeared in --help, and the file was simply never packed — so
# the documented way to rotate ENCRYPTION_KEY would have failed with "cannot find
# module" on a real host. Adding a tool must not require remembering to edit this
# file too.
cp "${ROOT}/dist/bundle/tools/"*.js "${STAGE}/tools/"
cp "${ROOT}/dist/bundle/portal/portal.js" "${STAGE}/portal/"
cp "${ROOT}/dist/bundle/portal/tools/"*.js "${STAGE}/portal/tools/"

# 2. Runtime assets
cp -R "${ROOT}/server/src/templates" "${STAGE}/templates"
cp -R "${ROOT}/packages/db/src/migrations" "${STAGE}/migrations"
cp -R "${ROOT}/client-portal/src/db/migrations" "${STAGE}/portal/migrations"

# 3. Frontends (must be built beforehand)
[[ -f "${ROOT}/ui/dist/index.html" ]] || { echo "ui/dist missing — run pnpm build:panel"; exit 1; }
mkdir -p "${STAGE}/ui"
cp -R "${ROOT}/ui/dist" "${STAGE}/ui/dist"
# The old text said "run npm run build in client-portal/frontend", which stopped
# working when the portal frontend joined the pnpm workspace (UI redesign,
# delivery 3): there is no per-package npm install any more, and the command CI
# actually runs is the filtered pnpm one below. An error message that names a
# command which no longer exists costs more than no message at all.
[[ -f "${ROOT}/client-portal/public/dist/index.html" ]] \
  || { echo "portal frontend missing (${ROOT}/client-portal/public/dist/index.html) -- run: pnpm --filter @fd/client-portal-frontend run build" >&2; exit 1; }
mkdir -p "${STAGE}/portal/public"
cp -R "${ROOT}/client-portal/public/dist" "${STAGE}/portal/public/dist"

# 4. Server-side scripts & units
mkdir -p "${STAGE}/scripts"
# This copy used to be `... 2>/dev/null || true` -- a release step that
# "succeeds" having done nothing, which is worse than one that fails. Everything
# the tarball ships as root lives behind this one glob: the server CLI, the
# systemd units, install.sh, harden-host.sh and every fd-* helper (release-dist
# invariant 5, "only scripts/dist/* is live"). A glob that matched nothing -- or
# a cp that failed halfway -- produced a green build whose tarball simply had no
# scripts/ in it, and nothing downstream would have noticed: build/smoke-test.sh
# boots the panel and the portal, and never looks at scripts/ at all. So an
# empty match must fail the build, loudly, here.
shopt -s nullglob
dist_scripts=("${ROOT}/scripts/dist/"*)
shopt -u nullglob
[[ ${#dist_scripts[@]} -gt 0 ]] \
  || { echo "no files matched ${ROOT}/scripts/dist/* -- the tarball would ship without the server CLI, the systemd units and every root helper" >&2; exit 1; }
cp "${dist_scripts[@]}" "${STAGE}/scripts/"
cp "${ROOT}/scripts/prepare-host.sh" "${ROOT}/scripts/bootstrap-server.sh" "${STAGE}/scripts/"

# 5. Vendor binaries: restic + sqlite3 CLI, downloaded and SHA-verified by
# build/fetch-vendor.sh (CI step, or run by hand). assemble.sh never touches
# the network itself -- a missing build/vendor/* must fail loudly here, not
# silently ship whatever binary happened to be on the build machine already.
mkdir -p "${STAGE}/vendor"
for bin in restic sqlite3; do
  [[ -x "${ROOT}/build/vendor/${bin}" ]] \
    || { echo "build/vendor/${bin} missing or not executable -- run build/fetch-vendor.sh first"; exit 1; }
  cp "${ROOT}/build/vendor/${bin}" "${STAGE}/vendor/${bin}"
done

# 6. Native deps: deploy the repository-pinned graph for THIS platform.
# pnpm deploy reads the committed workspace lock, verifies fetched bytes against
# its integrity hashes, and preserves the root lifecycle-script allowlist.
RUNTIME_STAGE="${STAGE}/.runtime-package"
pnpm --dir "${ROOT}" --filter frostdeploy-runtime deploy --prod "${RUNTIME_STAGE}" >/dev/null
mv "${RUNTIME_STAGE}/node_modules" "${STAGE}/node_modules"
cp "${RUNTIME_STAGE}/package.json" "${ROOT}/pnpm-lock.yaml" "${STAGE}/"
rm -rf "${RUNTIME_STAGE}"
node -e "require('${STAGE}/node_modules/better-sqlite3')" \
  || { echo 'better-sqlite3 failed to load'; exit 1; }

echo "${VERSION}" > "${STAGE}/VERSION"

# 7. Tarball
mkdir -p "${ROOT}/dist"
TARBALL="${ROOT}/dist/frostdeploy-${VERSION}-${PLATFORM}.tar.gz"
# rename-frozen: same reason as STAGE above — the packed top-level entry is the
# name the old CLI on live hosts moves by. Keep `frostdeploy-<version>`.
tar -czf "${TARBALL}" -C "${ROOT}/dist/stage" "frostdeploy-${VERSION}"
echo "✔ ${TARBALL}"
