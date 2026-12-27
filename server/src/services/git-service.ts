interface CommitInfo {
  sha: string;
  message: string;
  author: string;
  date: string;
}

interface CacheEntry {
  data: CommitInfo[];
  etag: string | null;
  timestamp: number;
}

const CACHE_TTL_MS = 60_000;
const cache = new Map<string, CacheEntry>();

/**
 * The repo-name group used to be `[^/.]+` — stops at the first dot — which
 * silently truncated any dotted repo name (`user.github.io` -> `user`,
 * `my.awesome.app` -> `my`) into something that then 404'd against GitHub.
 * The old clone-based detector never hit this: it cloned the raw URL as
 * given and never re-parsed owner/repo out of it. This branch routes
 * detection (and getBranches/getCommits/grant-access) through
 * `parseGitHubUrl`, so the truncation became a real regression (finding
 * I-3) — dotted names are common for GitHub Pages repos in particular.
 *
 * Fix: `[^/]+?` (lazy, dots allowed) for both groups, with `(?:\.git)?\/?$`
 * anchoring the end — this strips exactly one trailing `.git` and/or a
 * single trailing slash, and nothing else, so a dot anywhere inside the repo
 * name (not just at a `.git` boundary) survives intact. All current callers
 * pre-validate the URL shape (`GITHUB_URL_RE` in detector-service.ts /
 * pipeline/git.ts) to `github.com/<owner>/<repo>[.git]` with no extra path
 * segments before ever reaching this function, so anchoring at `$` is safe
 * and does not regress those callers.
 */
export function parseGitHubUrl(url: string): { owner: string; repo: string } {
  const match = url.match(/github\.com\/([^/]+?)\/([^/]+?)(?:\.git)?\/?$/);
  if (!match) throw new Error(`Invalid GitHub URL: ${url}`);
  return { owner: match[1]!, repo: match[2]! };
}

/**
 * Carries an HTTP status so the route can respond cleanly (400/404) instead of
 * an unhandled 500 — a private repo without a stored PAT, or one that simply
 * doesn't exist, is an everyday occurrence in the new-project wizard, not a
 * server fault.
 */
export class GithubApiError extends Error {
  status: number;
  /**
   * True when a 403 carries `x-ratelimit-remaining: 0` — GitHub overloads 403
   * for both auth/permission problems and an exhausted rate limit (see
   * `getCommits` below for the same header check). Callers that can cheaply
   * see the response headers (detector-service.ts's `githubApiErrorFor`) set
   * this so a rate-limited request is classified as "try again later" rather
   * than "your token is bad" (Task 4: honest detection failures).
   */
  rateLimited?: boolean;
  constructor(message: string, status: number, rateLimited?: boolean) {
    super(message);
    this.name = 'GithubApiError';
    this.status = status;
    this.rateLimited = rateLimited;
  }
}

/**
 * Distinguishes an expired/revoked-token GitHub 401/403 from every other
 * failure so callers (routes) can show "your token is dead" instead of a
 * generic 500 — no string-matching on the message required.
 */
export class GitHubAuthError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'GitHubAuthError';
    this.status = status;
  }
}

/**
 * The single Russian line the panel shows when GitHub refuses the panel's
 * credentials (F-11). Since F-7 the credential may be a GitHub App
 * installation token OR the owner's PAT (`services/repo-credentials.ts`'s
 * `resolveGithubToken` picks), so the text names both places to look instead
 * of blaming the PAT the way it did when the PAT was the only possibility.
 */
export const GITHUB_AUTH_MESSAGE =
  'GitHub отклонил учётные данные панели. Проверьте GitHub App (Настройки → GitHub App) ' +
  'или Personal Access Token в настройках платформы.';

/**
 * 401 is always bad credentials. 403 is overloaded: GitHub returns it BOTH for
 * auth/permission problems AND for an exhausted rate limit — the latter carries
 * `x-ratelimit-remaining: 0`, so that case is excluded to avoid telling the
 * owner to replace a credential that is actually fine (it's a transient
 * rate-limit, surfaced as a generic error instead).
 */
export function isGithubAuthFailure(response: Response): boolean {
  if (response.status === 401) return true;
  if (response.status !== 403) return false;
  return response.headers.get('x-ratelimit-remaining') !== '0';
}

/**
 * GitHub sends this header on authenticated requests made with a
 * fine-grained/classic PAT that has an expiry ("2026-10-27 12:00:00 UTC");
 * it's absent for tokens with no expiry (and for unauthenticated requests).
 */
export function readTokenExpiry(response: Response): string | null {
  return response.headers.get('github-authentication-token-expiration');
}

export interface TokenValidationResult {
  valid: boolean;
  status: number;
  expiresAt: string | null;
  scopes?: string | null;
}

/**
 * Checks a PAT against GitHub without spending real rate-limit budget:
 * /rate_limit is explicitly exempted from counting against the limit, so this
 * is safe to call on every settings save (and cheaply, elsewhere) just to
 * read back validity + the token's expiry/scopes headers.
 */
export async function validateGithubToken(pat: string): Promise<TokenValidationResult> {
  const response = await fetch('https://api.github.com/rate_limit', {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'FrostDeploy/0.1',
      Authorization: `Bearer ${pat}`,
    },
  });

  return {
    valid: response.ok,
    status: response.status,
    expiresAt: readTokenExpiry(response),
    scopes: response.headers.get('x-oauth-scopes'),
  };
}

export interface BranchesResult {
  defaultBranch: string;
  branches: string[];
}

/**
 * The repo's default branch plus its branch names, for the wizard's branch
 * picker (AUDIT: users had to hand-type 'master' when the field defaulted to
 * 'main' and the wrong guess 500'd on deploy). Works unauthenticated for
 * public repos when no PAT is configured; GitHub returns 404 for both "does
 * not exist" and "private, no access" — those cases are indistinguishable
 * from here, so both surface as one clear not-found message.
 *
 * Only the first page (100 branches) is fetched — plenty for a picker; repos
 * with more are truncated rather than paginated.
 */
/**
 * Читает ли ЭТОТ токен ЭТОТ репозиторий (CMS-F31).
 *
 * Нужна отдельно от `getBranches`, потому что вопрос другой: не «какие ветки»,
 * а «не подсунули ли нам мёртвый токен». Живой прогон 2026-09-07: панель
 * приняла протухший PAT молча, положила его клиенту, и отказ всплыл через
 * минуту у КЛИЕНТА как «Не удалось загрузить коллекции — попробуйте позже»
 * (в журнале портала — `GitHub API error … 401 Unauthorized`). Владелец при
 * этом видел успех.
 *
 * Не бросает: вызывающему нужен вердикт, а не исключение, — он превращает его
 * в понятный отказ ДО того, как создаст клиента.
 */
export async function repoReadableWith(
  repoUrl: string,
  token: string,
): Promise<{ ok: true } | { ok: false; status: number; reason: string }> {
  let owner: string, repo: string;
  try {
    ({ owner, repo } = parseGitHubUrl(repoUrl));
  } catch {
    return { ok: false, status: 400, reason: 'ссылка на репозиторий не разобрана' };
  }
  let res: Response;
  try {
    res = await fetch(
      `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
      {
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': 'FrostDeploy/0.1',
          Authorization: `Bearer ${token}`,
        },
      },
    );
  } catch {
    // Сеть отвалилась — это НЕ «токен плохой». Пропускаем: ошибиться в сторону
    // отказа здесь значит не дать выдать доступ из-за чужой сетевой икоты.
    return { ok: true };
  }
  if (res.ok) return { ok: true };
  if (isGithubAuthFailure(res)) {
    return { ok: false, status: res.status, reason: 'токен не принят GitHub' };
  }
  if (res.status === 404) {
    return { ok: false, status: 404, reason: 'репозиторий не найден или токен к нему не допущен' };
  }
  return { ok: true }; // прочие коды (5xx, лимит) — не вина токена
}

export async function getBranches(repoUrl: string, token?: string): Promise<BranchesResult> {
  const { owner, repo } = parseGitHubUrl(repoUrl);

  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'FrostDeploy/0.1',
  };
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const repoRes = await fetch(
    `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
    { headers },
  );
  if (repoRes.status === 404) {
    throw new GithubApiError(
      token
        ? 'Репозиторий не найден или учётные данные панели не имеют к нему доступа'
        : 'Репозиторий не найден или закрыт — для приватных репозиториев подключите GitHub App или токен в настройках',
      404,
    );
  }
  // F-11: 401/403 is GitHub refusing our credentials, not a malformed request.
  // Left as a plain GithubApiError, the route reported it as a 400 with a raw
  // English message and the panel showed «нет связи с сервером»; typed, it gets
  // the same 502/GITHUB_AUTH envelope GET /:id/commits already had. The
  // rate-limit flavour of 403 (`x-ratelimit-remaining: 0`) is excluded — the
  // credential is fine there, the budget isn't.
  if (isGithubAuthFailure(repoRes)) {
    throw new GitHubAuthError(
      repoRes.status,
      `GitHub API error: ${repoRes.status} ${repoRes.statusText}`,
    );
  }
  if (!repoRes.ok) {
    throw new GithubApiError(
      `GitHub API error: ${repoRes.status} ${repoRes.statusText}`,
      repoRes.status,
    );
  }
  const repoBody = (await repoRes.json()) as { default_branch: string };

  const branchesRes = await fetch(
    `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches?per_page=100`,
    { headers },
  );
  if (isGithubAuthFailure(branchesRes)) {
    throw new GitHubAuthError(
      branchesRes.status,
      `GitHub API error: ${branchesRes.status} ${branchesRes.statusText}`,
    );
  }
  if (!branchesRes.ok) {
    throw new GithubApiError(
      `GitHub API error: ${branchesRes.status} ${branchesRes.statusText}`,
      branchesRes.status,
    );
  }
  const branchesBody = (await branchesRes.json()) as Array<{ name: string }>;

  return {
    defaultBranch: repoBody.default_branch,
    branches: branchesBody.map((b) => b.name),
  };
}

/**
 * Список коммитов ветки. По умолчанию отдаётся из кэша (60 с) — так его
 * читает список коммитов в панели, где лишний запрос к GitHub не нужен.
 *
 * CMS-F31: `skipCache` обязателен для того, кто РЕШАЕТ, ЧТО ДЕПЛОИТЬ
 * (`resolveLatestCommit`). Кэш там молча публиковал не тот коммит: две правки
 * контента подряд из CMS-портала укладываются в 60 секунд легко, второй
 * `resolveLatestCommit` возвращал HEAD из кэша — предыдущий, — и очередь
 * схлопывала оба деплоя в пересборку одного и того же SHA. Панель при этом
 * рапортовала «успех», а сайт оставался позади репозитория, и следующего
 * триггера уже не было. Воспроизведено на стенде 2026-08-31: репозиторий на
 * `106f3c10`, живой сайт на `79490ec8` — два коммита назад, удалённый товар
 * остался на сайте.
 *
 * Обход кэша не стоит лимита запросов: etag сохраняется и уходит в
 * `If-None-Match`, поэтому «ничего не изменилось» приходит как 304, а он у
 * GitHub не тарифицируется.
 */
export async function getCommits(
  repoUrl: string,
  branch: string,
  token?: string,
  options?: { skipCache?: boolean },
): Promise<CommitInfo[]> {
  const { owner, repo } = parseGitHubUrl(repoUrl);
  const cacheKey = `${owner}/${repo}:${branch}`;

  const cached = cache.get(cacheKey);
  if (!options?.skipCache && cached && Date.now() - cached.timestamp < CACHE_TTL_MS) {
    return cached.data;
  }

  const apiUrl = `https://api.github.com/repos/${owner}/${repo}/commits?sha=${encodeURIComponent(branch)}&per_page=15`;

  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'FrostDeploy/0.1',
  };

  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  // Conditional request if we have a stale etag
  if (cached?.etag) {
    headers['If-None-Match'] = cached.etag;
  }

  const response = await fetch(apiUrl, { headers });

  if (response.status === 304 && cached) {
    cached.timestamp = Date.now();
    return cached.data;
  }

  if (isGithubAuthFailure(response)) {
    throw new GitHubAuthError(
      response.status,
      `GitHub API error: ${response.status} ${response.statusText}`,
    );
  }

  if (!response.ok) {
    throw new Error(`GitHub API error: ${response.status} ${response.statusText}`);
  }

  const body = (await response.json()) as Array<{
    sha: string;
    commit: {
      message: string;
      author: { name: string; date: string };
    };
  }>;

  const commits: CommitInfo[] = body.map((c) => ({
    sha: c.sha,
    message: c.commit.message.split('\n')[0]!,
    author: c.commit.author.name,
    date: c.commit.author.date,
  }));

  const etag = response.headers.get('etag');
  cache.set(cacheKey, { data: commits, etag, timestamp: Date.now() });

  return commits;
}
