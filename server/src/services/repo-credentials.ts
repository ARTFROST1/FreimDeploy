import type { DbClient } from '@fd/db';
import { getGithubPat } from './settings-service.js';
import {
  getGithubApp,
  getInstallationToken,
  resolveInstallationRepo,
  canonicalGithubRepo,
} from './github-app-service.js';
import { rememberGithubRepoId } from './repo-identity.js';

/**
 * Source of git-clone credentials for SITE repositories (Ключ B in the
 * design spec — NOT the panel's own update channel). Synchronous by
 * construction (a plain settings read) — `GithubAppCredentialProvider`
 * below uses this as its own PAT-fallback leg, but does NOT implement this
 * interface itself: resolving an installation token needs a JWT mint + REST
 * round-trip, which can't fit a sync signature. Nothing external constructs
 * `PatCredentialProvider` directly for the live deploy pipeline any more —
 * see `GithubAppCredentialProvider`/`worker-bootstrap.ts` below.
 */
export interface RepoCredentialProvider {
  getCloneToken(): string | undefined;
}

export class PatCredentialProvider implements RepoCredentialProvider {
  constructor(private readonly db: DbClient) {}

  getCloneToken(): string | undefined {
    return getGithubPat(this.db);
  }
}

/** `git.ts`'s credential file, unchanged by this task. */
export interface GitCredentials {
  username: string;
  password: string;
}

/**
 * THE single place any GitHub credential is resolved — clone auth and REST
 * API calls alike (QA F-7).
 *
 * Task П3 introduced the App only for the deploy pipeline's `git clone`;
 * everything else (commit lists, branch lists, framework detection,
 * «Задеплоить последний», the CMS-portal redeploy, reading
 * `frostdeploy.json`) kept calling `getGithubPat` directly. On a live install
 * with a working App on all 70 repos, swapping the PAT for a bogus value
 * therefore broke every one of those paths while deploys kept working — the
 * App was, in practice, wired into one code path out of eight.
 *
 * Precedence, unchanged from what `GithubAppCredentialProvider` already did
 * for clones and now shared by everyone:
 *
 * 1. the App's installation token — only when the App is configured, has
 *    completed installation, AND the installation can actually see this repo;
 * 2. otherwise the owner's PAT;
 * 3. otherwise nothing (`undefined`) — public repos still work unauthenticated.
 *
 * Silent fallback is deliberate (a broken App must not take the panel down
 * when a PAT is present), and so is the `console.warn` on the App leg: it is
 * the only signal that distinguishes "App is broken" from "App was never
 * configured".
 *
 * Callers pass the plain token on to the existing `token?: string` parameter
 * of `git-service.ts` / `detector-service.ts` — those helpers never cared
 * WHERE the bearer came from, so no signature had to grow a provider object.
 */
export async function resolveGithubToken(
  db: DbClient,
  repoUrl: string,
): Promise<string | undefined> {
  const appToken = await tryInstallationToken(db, repoUrl);
  if (appToken) return appToken;
  return getGithubPat(db);
}

async function tryInstallationToken(db: DbClient, repoUrl: string): Promise<string | undefined> {
  const app = getGithubApp(db);
  if (!app || app.installationId === null) return undefined;

  try {
    // Both the accessibility check AND the mint itself can fail on a
    // configured-but-broken App (revoked key, GitHub outage) — either
    // must fall back to PAT rather than break every deploy of an
    // App-eligible repo, so the whole thing is one try/catch.
    const repo = await resolveInstallationRepo(db, repoUrl);
    if (!repo) return undefined;
    // §4.3: попутный засев числовой личности репозитория. Точка выбрана не
    // случайно — сюда приходит КАЖДОЕ обращение панели к GitHub (деплой,
    // список коммитов и веток, детект фреймворка, чтение frostdeploy.json), а
    // `resolveInstallationRepo` только что нашёл нужную строку в уже
    // закэшированном списке установки. Ни одного лишнего запроса наружу, и
    // проект узнаёт свой id при первом же касании после обновления панели —
    // ДО того, как репозиторий кто-нибудь перенесёт.
    //
    // Отдельный try/catch, потому что это побочная работа: отказ записи
    // (заблокированная база, гонка с параллельной правкой) не имеет права
    // лишить деплой кредов, за которыми сюда пришли.
    try {
      rememberGithubRepoId(db, { repoId: repo.id, fullName: repo.fullName });
    } catch {
      // Молча: единственное последствие — id выяснится на следующем касании.
    }
    return await getInstallationToken(db);
  } catch (err) {
    // Review fix (task П3 M1): a silent catch here meant the App could
    // degrade to PAT forever with zero visibility — a revoked key or a
    // GitHub outage would look identical to "App simply isn't configured".
    // No token/secret material in the message — only the canonical repo
    // name (never the full URL, which could carry a credential-embedded
    // form) and the error text, which comes from our own fetch/JWT code,
    // never from response bodies that might echo a header back.
    console.warn(
      `[github-app] fallback to PAT for ${canonicalGithubRepo(repoUrl) ?? '<unparseable repo>'}: ${
        err instanceof Error ? err.message : 'unknown error'
      }`,
    );
    return undefined;
  }
}

/**
 * GitHub App credential path (task П3, ROADMAP §4.1): the clone-shaped face of
 * `resolveGithubToken` above — same precedence, wrapped in the
 * `{username, password}` pair `git.ts`'s credential file wants. Fully wired
 * into the live deploy pipeline — `worker-bootstrap.ts`'s `initWorker`
 * constructs one of these and adapts `resolveRepoCredentials` into
 * `PipelineDeps.getRepoCredentials(repoUrl)` (`deploy-pipeline.ts`), which both
 * `deploy-pipeline.ts` and `guest-pipeline.ts` `await` right before their
 * `ensureSource` (`git.ts`) fetch step.
 *
 * Deliberately NOT a `RepoCredentialProvider` — that interface's
 * `getCloneToken()` is synchronous, while minting/validating an installation
 * token is inherently async (JWT + up to two GitHub API round trips).
 * `PipelineDeps.getRepoCredentials` is async precisely to accommodate this;
 * `git.ts`'s credential-file mechanic underneath is untouched — it always
 * only ever saw a plain token string, PAT or App alike.
 */
export class GithubAppCredentialProvider {
  constructor(private readonly db: DbClient) {}

  async resolveRepoCredentials(repoUrl: string): Promise<GitCredentials | undefined> {
    const token = await resolveGithubToken(this.db, repoUrl);
    return token ? { username: 'x-access-token', password: token } : undefined;
  }
}
