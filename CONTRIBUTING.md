# Contributing to Freim Deploy

Use Node.js 22.23.4 or newer in the 22.x series and pnpm 10.32.1.

```bash
git clone https://github.com/ARTFROST1/FreimDeploy.git
cd FreimDeploy
pnpm install --frozen-lockfile
cp .env.example .env
pnpm db:migrate
```

Run `pnpm dev:server` and `pnpm dev:ui` in separate terminals. Open
`http://localhost:5173`. Use a disposable database for development and tests.

Run `pnpm typecheck` and `pnpm test` before submitting a pull request.
Use Conventional Commits for changes that will feed into the release version calculation.

The Astro landing site lives in `landing/site`. Run `npm ci` there and
use `npm run dev` for preview or `npm test` for its build and checks.

Changes to the installer must update both `install.sh` and
`scripts/dist/install.sh`. The top-level path is used by existing installation instructions.

## Official releases

The repository owner can run the **release** workflow from `main` or push a
new `vX.Y.Z` release tag. The first release after the source import needs an
explicit version above the latest existing tag.

The build job has read-only repository access. The publish job in the
`release-signing` environment uses the built-in GitHub Actions token and the
environment secret `FD_SIGNING_KEY`. The repository owner approves access to that
environment before signing. It verifies the signature against the
public key embedded in the installer before publishing. The release becomes
available to the updater after all three assets have been uploaded and verified.

The landing site uses the **landing** workflow and its `github-pages`
environment. A push affecting the site, a scheduled run, or a manual run
rebuilds the site with the latest release information.

Report potential security issues through
[GitHub private vulnerability reporting](https://github.com/ARTFROST1/FreimDeploy/security/advisories/new).
