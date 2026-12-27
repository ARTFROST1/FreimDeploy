import {
  readFileSync as fsReadFileSync,
  existsSync as fsExistsSync,
  readdirSync as fsReaddirSync,
} from 'node:fs';
import { join } from 'node:path';
import { FRAMEWORKS, parseFrostdeployConfig, pickPrimaryOf } from '@fd/shared';
import type {
  Framework,
  DetectedService,
  ServiceRole,
  ServiceRuntime,
  DetectResult,
  DetectSource,
  FrostdeployConfig,
  ServiceEntry,
} from '@fd/shared';
import { GithubApiError, parseGitHubUrl } from './git-service.js';

/**
 * Raw tree-detection guess — no frostdeploy.json overlay yet. `fromFallback`
 * is true exactly when the final "nothing matched" branch of
 * `detectFrameworkInDir` fired (equivalently: framework === 'static', since
 * 'static' never appears in `frameworkOrder` and so is never itself matched
 * by a marker/config-file/script check) — reported explicitly rather than
 * re-derived from the framework value at every call site, so a future
 * addition of a real "detected as static" signal can't silently break the
 * "was this actually found, or just a guess" distinction that
 * `detectFrameworkWithConfig`'s `kind` overlay and `nothingDetected` rely on.
 */
interface FrameworkDetection {
  framework: Framework;
  /**
   * `null` — «шага сборки нет», а не «не знаем». Появилось с MS-F1: у
   * догадочного `static` команда берётся из репозитория, а не из таблицы
   * фреймворков, и репозиторий без скрипта `build` честно не имеет её вовсе.
   */
  buildCmd: string | null;
  startCmd: string | null;
  outputDir: string;
  fromFallback: boolean;
}

// Only public/PAT-authenticated GitHub HTTPS URLs are supported — the wizard
// never accepts an arbitrary git remote, so the reader below can talk to the
// GitHub Contents API exclusively (no generic git transport needed).
const GITHUB_URL_RE = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+(?:\.git)?$/;

/**
 * Distinguishes the URL-shape guard's failure from every other detection
 * error (Task 4: honest detection failures) so `classifyDetectError` below
 * can tell "this isn't a GitHub URL at all" apart from "GitHub rejected a
 * request for this URL" via `instanceof`, not by matching on the message
 * text (which is also the exact string shown to the user, and shouldn't be
 * load-bearing for classification).
 */
export class InvalidRepoUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidRepoUrlError';
  }
}

// ---------------------------------------------------------------------------
// Honest detection failures (Task 4)
// ---------------------------------------------------------------------------
//
// Before this, the /detect and /detect-services routes awaited
// detectFramework/detectProjectServices with no try/catch: any throw fell
// into the global errorHandler, which in production collapses EVERYTHING
// (an expired token, a private repo, a 120s-timeout on a huge repo, a typo'd
// URL) into the one bare "Внутренняя ошибка сервера. Попробуйте позже." —
// and the wizard then showed a hint that only ever blamed the URL/token,
// even for a timeout that has nothing to do with either. `classifyDetectError`
// turns whatever detectFramework/detectProjectServices threw into a typed
// reason the route can report as a 4xx envelope (never a bare 401/403 — the
// UI's api client treats a top-level 401 with code SESSION_EXPIRED as "log
// the admin out", so an upstream GitHub auth failure must never reuse that
// status) and the wizard can pick a hint for.

export type DetectFailureReason =
  | 'auth'
  | 'rate_limit'
  | 'not_found'
  | 'timeout'
  | 'invalid_url'
  | 'unknown';

export type DetectFailureCode =
  | 'DETECT_AUTH'
  | 'DETECT_RATE_LIMIT'
  | 'DETECT_NOT_FOUND'
  | 'DETECT_TIMEOUT'
  | 'DETECT_INVALID_URL'
  | 'DETECT_FAILED';

export interface DetectFailure {
  reason: DetectFailureReason;
  code: DetectFailureCode;
  /** Short, human-readable (Russian) description of WHAT happened — the
   * wizard shows this verbatim; a separate per-code hint (ui/src/lib) tells
   * the owner WHAT TO DO about it. Never includes the raw upstream error
   * (status text, GitHub's own message) — that's logged server-side instead,
   * see the routes' console.error call. */
  message: string;
}

/**
 * Classifies whatever `detectFramework`/`detectProjectServices` threw into a
 * `DetectFailure` the route can turn into a 422 envelope. `unknown` is the
 * catch-all — still a typed reason (never a rethrow), so the wizard always
 * gets structure to render instead of occasionally falling through to the
 * generic errorHandler's bare 500.
 */
export function classifyDetectError(err: unknown): DetectFailure {
  if (err instanceof InvalidRepoUrlError) {
    return {
      reason: 'invalid_url',
      code: 'DETECT_INVALID_URL',
      message: 'Ссылка на репозиторий не распознана.',
    };
  }

  if (err instanceof GithubApiError) {
    if (err.status === 403 && err.rateLimited) {
      return {
        reason: 'rate_limit',
        code: 'DETECT_RATE_LIMIT',
        message: 'GitHub временно ограничил число запросов к API.',
      };
    }
    if (err.status === 401 || err.status === 403) {
      return {
        reason: 'auth',
        code: 'DETECT_AUTH',
        message: 'GitHub отклонил доступ к репозиторию.',
      };
    }
    if (err.status === 404) {
      return {
        reason: 'not_found',
        code: 'DETECT_NOT_FOUND',
        message: 'Репозиторий или ветка не найдены.',
      };
    }
    return {
      reason: 'unknown',
      code: 'DETECT_FAILED',
      message: 'Не удалось прочитать репозиторий с GitHub.',
    };
  }

  // AbortSignal.timeout(...) rejects fetch with a DOMException named
  // 'TimeoutError' (verified against Node's undici-backed fetch — a manually
  // aborted AbortController would instead surface 'AbortError'; both are
  // treated the same here since neither is ever triggered by this code
  // outside the per-request timeout).
  if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
    return {
      reason: 'timeout',
      code: 'DETECT_TIMEOUT',
      message: 'Не удалось прочитать репозиторий за отведённое время.',
    };
  }

  return {
    reason: 'unknown',
    code: 'DETECT_FAILED',
    message: 'Не удалось прочитать репозиторий с GitHub.',
  };
}

// ---------------------------------------------------------------------------
// RepoReader — an async "read a few files out of a repo" abstraction
// ---------------------------------------------------------------------------
//
// Detection only ever needs a handful of manifest/config files plus a
// top-level directory listing (for monorepo candidates) — never a full
// working tree. `RepoReader` lets the `*InDir` detection logic below stay
// oblivious to where those bytes come from: `githubRepoReader` fetches them
// one-by-one over the GitHub Contents API (see git-service.ts's `getBranches`
// for the header/auth pattern this reuses), while `fsRepoReader` reads a
// fixture tree on disk for the unit tests. All paths are repo-relative;
// '' means the repo root.

export interface RepoEntry {
  name: string;
  type: 'file' | 'dir';
}

export interface RepoReader {
  /** Does `path` exist (as a file or a directory)? */
  exists(path: string): Promise<boolean>;
  /** File contents as text, or null if `path` is absent (or not a file). */
  read(path: string): Promise<string | null>;
  /** Immediate children of `dirPath`, or [] if absent/not a directory. */
  list(dirPath: string): Promise<RepoEntry[]>;
  /**
   * Throws if the repo/ref this reader was built against doesn't exist at
   * all (finding I-1) — distinct from `exists`/`read`/`list`, which all
   * treat an individual path's 404 as "absent, keep going" (the overwhelming
   * majority of detection's own file/dir checks: most repos have no
   * frostdeploy.json, most candidates lack some Astro config filename, etc —
   * none of that is an error). A 404 on the repo ROOT itself has no such
   * benign reading: it means the repo doesn't exist, the branch/ref has no
   * commit, or (unauthenticated) the repo is private. Optional — only the
   * network-backed reader (`GithubRepoReader`) has anything real to check
   * here; a fixture-tree reader's "repo" is just a directory the test
   * already created. Callers invoke this exactly once, up front, against the
   * UNSCOPED reader — a `rootDir` the user typed may legitimately not exist
   * yet under an otherwise-real repo, and that must stay a plain "absent"
   * outcome, not this failure (see detectFrameworkWithConfig).
   */
  ensureRootExists?(): Promise<void>;
}

function splitPath(path: string): { dir: string; name: string } {
  const trimmed = path.replace(/^\/+|\/+$/g, '');
  const idx = trimmed.lastIndexOf('/');
  if (idx === -1) return { dir: '', name: trimmed };
  return { dir: trimmed.slice(0, idx), name: trimmed.slice(idx + 1) };
}

/**
 * Filesystem-backed `RepoReader` (sync fs wrapped in async methods) so the
 * existing fixture-tree unit tests (detector-service.test.ts,
 * detector-astro.test.ts) keep working unchanged in shape — only need to
 * wrap the fixture dir and await the now-async detection helpers.
 */
export function fsRepoReader(baseDir: string): RepoReader {
  const resolve = (path: string) => (path ? join(baseDir, path) : baseDir);

  return {
    async exists(path: string): Promise<boolean> {
      return fsExistsSync(resolve(path));
    },
    async read(path: string): Promise<string | null> {
      const full = resolve(path);
      if (!fsExistsSync(full)) return null;
      try {
        return fsReadFileSync(full, 'utf-8');
      } catch {
        return null;
      }
    },
    async list(dirPath: string): Promise<RepoEntry[]> {
      const full = resolve(dirPath);
      if (!fsExistsSync(full)) return [];
      try {
        return fsReaddirSync(full, { withFileTypes: true }).map((entry) => ({
          name: entry.name,
          type: entry.isDirectory() ? 'dir' : 'file',
        }));
      } catch {
        return [];
      }
    },
    // No-op: every fixture-tree test builds `baseDir` itself (mkdtempSync)
    // before ever constructing this reader, so "does the repo root exist" is
    // never in question here — only GithubRepoReader (below) has a real
    // network round trip that can actually fail this check.
    async ensureRootExists(): Promise<void> {},
  };
}

// Floor for GitHub Contents API requests. With blob:none-style single-file
// fetches (no clone, no working tree) this should never be approached — it's
// here so a slow/flaky network degrades instead of the old 30s clone timeout
// tripping on a large repo.
const GITHUB_REQUEST_TIMEOUT_MS = 120_000;

function githubHeaders(pat: string | undefined, accept: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: accept,
    'User-Agent': 'FrostDeploy/0.1',
  };
  // Same header pattern as git-service.ts's getBranches/getCommits: Bearer
  // token only when a PAT is configured, never embedded in the URL.
  if (pat) headers['Authorization'] = `Bearer ${pat}`;
  return headers;
}

function githubApiErrorFor(res: Response): GithubApiError {
  // Same rate-limit-vs-auth distinction as git-service.ts's getCommits — cheap
  // here too, since the response headers are already in hand.
  const rateLimited = res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0';
  return new GithubApiError(
    `GitHub API error: ${res.status} ${res.statusText}`,
    res.status,
    rateLimited,
  );
}

/**
 * GitHub Contents API-backed `RepoReader`. Fetches exactly the files/listings
 * detection asks for — no clone, no temp directory, no git subprocess — which
 * is what keeps a 249 MB repo from blowing the old 30s clone timeout (it used
 * to clone the whole thing just to read a handful of manifest files).
 *
 * Directory listings are cached per path for the reader's lifetime, and
 * `exists()` is answered from the parent directory's cached listing, so an
 * existence check never costs an extra request beyond the listing itself.
 */
class GithubRepoReader implements RepoReader {
  private readonly owner: string;
  private readonly repo: string;
  private readonly branch: string | undefined;
  private readonly pat: string | undefined;
  // path -> in-flight/resolved listing; null entry means "path is absent or
  // not a directory" (a 404, or the Contents API returning a single file
  // object instead of an array).
  private readonly listingCache = new Map<string, Promise<RepoEntry[] | null>>();

  constructor(repoUrl: string, branch: string | undefined, pat: string | undefined) {
    const { owner, repo } = parseGitHubUrl(repoUrl);
    this.owner = owner;
    this.repo = repo;
    this.branch = branch;
    this.pat = pat;
  }

  private contentsUrl(path: string): string {
    const encodedPath = path.split('/').filter(Boolean).map(encodeURIComponent).join('/');
    const base = `https://api.github.com/repos/${encodeURIComponent(this.owner)}/${encodeURIComponent(this.repo)}/contents${encodedPath ? `/${encodedPath}` : ''}`;
    return this.branch ? `${base}?ref=${encodeURIComponent(this.branch)}` : base;
  }

  private fetchListing(dirPath: string): Promise<RepoEntry[] | null> {
    const normalized = dirPath.replace(/^\/+|\/+$/g, '');
    const cached = this.listingCache.get(normalized);
    if (cached) return cached;

    const promise = this.fetchListingUncached(normalized);
    this.listingCache.set(normalized, promise);
    return promise;
  }

  private async fetchListingUncached(dirPath: string): Promise<RepoEntry[] | null> {
    const res = await fetch(this.contentsUrl(dirPath), {
      headers: githubHeaders(this.pat, 'application/vnd.github+json'),
      signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw githubApiErrorFor(res);

    const body = (await res.json()) as unknown;
    if (!Array.isArray(body)) return null; // path exists but is a file, not a dir

    return body.map((entry) => ({
      name: (entry as { name: string }).name,
      type: (entry as { type: string }).type === 'dir' ? 'dir' : 'file',
    }));
  }

  // GitHub's Contents API caps a single directory listing response at 1000
  // entries — a root (or candidate dir) with more than that silently loses
  // the tail for candidate enumeration purposes. Not addressed here (no repo
  // in practice has 1000+ top-level entries); noted so a future giant-repo
  // report doesn't start from zero.
  async list(dirPath: string): Promise<RepoEntry[]> {
    return (await this.fetchListing(dirPath)) ?? [];
  }

  /** See `RepoReader.ensureRootExists`'s doc comment for why this exists and
   * why it's the one place a 404 is NOT treated as "absent, keep going". */
  async ensureRootExists(): Promise<void> {
    // Shares `fetchListing`'s cache with `list('')`/`exists()`'s root-listing
    // lookups — whichever of this or a later `list('')` runs first pays for
    // the one request, the other reads the cached result.
    const listing = await this.fetchListing('');
    if (listing === null) {
      // A repo root can never legitimately be "a file, not a directory" (the
      // other case fetchListingUncached collapses to null) — so null here
      // unambiguously means the 404 branch: repo/branch doesn't exist, or
      // (unauthenticated) it's private.
      throw new GithubApiError('GitHub API error: 404 Not Found', 404);
    }
  }

  async exists(path: string): Promise<boolean> {
    const { dir, name } = splitPath(path);
    if (name === '') return true; // '' is the repo root
    const listing = await this.fetchListing(dir);
    return listing?.some((entry) => entry.name === name) ?? false;
  }

  async read(path: string): Promise<string | null> {
    // application/vnd.github.raw+json returns the raw file bytes directly,
    // sidestepping the default response's base64 body (and its 1 MB limit).
    const res = await fetch(this.contentsUrl(path), {
      headers: githubHeaders(this.pat, 'application/vnd.github.raw+json'),
      signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw githubApiErrorFor(res);
    return res.text();
  }
}

/** Factory over the `GithubRepoReader` class — exported (rather than the
 * class itself) so callers/tests depend on the `RepoReader` interface, not
 * a concrete implementation. */
export function githubRepoReader(repoUrl: string, branch?: string, pat?: string): RepoReader {
  return new GithubRepoReader(repoUrl, branch, pat);
}

/**
 * Wraps `reader` so every path is prefixed with `rootDir` — the monorepo
 * offset that used to be a plain `join(tmpDir, rootDir)` on the clone
 * directory. `rootDir` falsy (null/undefined/'') is a no-op passthrough.
 */
export function scopedReader(reader: RepoReader, rootDir: string | null | undefined): RepoReader {
  if (!rootDir) return reader;
  const prefix = rootDir.replace(/^\/+|\/+$/g, '');
  const scoped = (path: string) => (path ? `${prefix}/${path}` : prefix);

  return {
    exists: (path: string) => reader.exists(scoped(path)),
    read: (path: string) => reader.read(scoped(path)),
    list: (dirPath: string) => reader.list(scoped(dirPath)),
  };
}

export async function detectFramework(
  repoUrl: string,
  branch?: string,
  pat?: string,
  rootDir?: string | null,
): Promise<DetectResult> {
  if (!GITHUB_URL_RE.test(repoUrl)) {
    throw new InvalidRepoUrlError(
      'Invalid repository URL: only public GitHub HTTPS URLs are supported',
    );
  }
  // frostdeploy.json is read from the UNSCOPED repo root — same as the deploy
  // pipeline (spec: file lives at the repo root, or rootDir for monorepos,
  // but rootDir itself can only come from the file's own `rootDir` field or
  // the caller, never be assumed before the file is read). Only the
  // tree-detection guess below gets scoped, once the effective rootDir
  // (user > file > none) is known.
  const rootReader = githubRepoReader(repoUrl, branch, pat);
  return detectFrameworkWithConfig(rootReader, rootDir);
}

/**
 * The reader-level half of `detectFramework` — no fetching/cloning of its
 * own, so it's testable directly against a fixture tree wrapped in
 * `fsRepoReader` (see detector-service.test.ts). Reads frostdeploy.json from
 * `rootReader`'s root and overlays it onto the tree-detection guess (spec
 * "detector reads frostdeploy.json first"): the file outranks anything
 * detection can infer, with per-field provenance the wizard can display.
 *
 * `userRootDir` is the caller-supplied rootDir (e.g. the wizard's rootDir
 * field once the owner has typed one) — it wins over `file.rootDir` because
 * an explicit field the user filled in wins over a guess, even a
 * config-file-sourced one, per the global "explicit user rootDir always
 * wins" constraint. Falsy (undefined/null/'') means "the user hasn't set one".
 */
export async function detectFrameworkWithConfig(
  rootReader: RepoReader,
  userRootDir?: string | null,
): Promise<DetectResult> {
  // Finding I-1: must run before anything else, and against `rootReader`
  // itself (never a `scopedReader`-wrapped view) — every read below this
  // point tolerates a 404 as "this particular file/dir is absent", which is
  // exactly wrong for "the repo/branch doesn't exist at all". See
  // `RepoReader.ensureRootExists`'s doc comment.
  await rootReader.ensureRootExists?.();
  const { config: file, warning: configWarning } = await readFrostdeployConfig(rootReader);
  // Дефект B1: у мультисервисного файла верхнеуровневых полей НЕТ по схеме
  // (`services[]` с ними взаимоисключающ), поэтому без этой строки такой файл
  // выглядел молчащим, и `/detect` отвечал эвристикой по корню репозитория.
  const effectiveFile = primaryEntryAsConfig(file) ?? file;

  const rootDir = userRootDir ? userRootDir : (effectiveFile?.rootDir ?? null);
  const rootDirSource: DetectResult['sources']['rootDir'] = userRootDir
    ? 'user'
    : effectiveFile?.rootDir
      ? 'frostdeploy.json'
      : null;

  const scoped = scopedReader(rootReader, rootDir);
  const detection = await detectFrameworkInDir(scoped);
  const runtimeDetection = await detectRuntimeRoleInDir(scoped, detection);
  return overlayFrostdeployConfig(
    detection,
    runtimeDetection,
    effectiveFile,
    configWarning,
    rootDir,
    rootDirSource,
  );
}

/**
 * Мультисервисный `frostdeploy.json`, свёрнутый к одному сервису — тому, чьи
 * настройки строка проекта и зеркалит: PRIMARY (`pickPrimaryOf` — первый
 * `web`/`static` в `services[]`, иначе первый сервис списка). Возвращает
 * `null`, если файла нет или он не объявляет `services[]`, — тогда работает
 * прежний, верхнеуровневый путь, байт-в-байт.
 *
 * Зачем перекладывать, а не читать `services[]` прямо в `overlayFrostdeployConfig`:
 * поля записи сервиса и верхнеуровневые поля — ОДНИ И ТЕ ЖЕ схемы
 * (`buildSchema`/`runSchema`/`rootDirSchema` в
 * `packages/shared/src/config/frostdeploy-config.ts`), так что приоритетность
 * «файл > дерево» остаётся в одной функции на оба режима. Разведёшь их —
 * получишь два места, где решается «что показать владельцу», и они разойдутся.
 *
 * `role` по умолчанию `'web'` — это ДЕФОЛТ ФОРМАТА (`resolveServices` применяет
 * ровно его), а не догадка по дереву, поэтому провенанс честно остаётся
 * «frostdeploy.json».
 *
 * Дефект B1 живого деплоя InstaSlider (2026-09-01): шаг 1 мастера объявлял
 * pnpm-монорепо «статическим сайтом» и предлагал ему `npm run build`, хотя
 * файл в репозитории описывал три node-сервиса.
 */
function primaryEntryAsConfig(file: FrostdeployConfig | null): FrostdeployConfig | null {
  if (!file?.services || file.services.length === 0) return null;
  const withDefaults = file.services.map((entry) => ({ ...entry, role: entry.role ?? 'web' }));
  // Непустой список — `pickPrimaryOf` возвращает undefined только на пустом.
  const primary = pickPrimaryOf(withDefaults)!;
  return {
    runtime: primary.runtime,
    role: primary.role,
    ...(primary.build !== undefined ? { build: primary.build } : {}),
    ...(primary.run !== undefined ? { run: primary.run } : {}),
    ...(primary.rootDir !== undefined ? { rootDir: primary.rootDir } : {}),
    ...(primary.nodeVersion !== undefined ? { nodeVersion: primary.nodeVersion } : {}),
    ...(primary.pythonVersion !== undefined ? { pythonVersion: primary.pythonVersion } : {}),
  };
}

/**
 * Tree-detection guess for the pair `DetectResult` carries besides the
 * framework: what the project IS (`runtime`) and whether it serves traffic
 * (`role`) — QA F-13.
 *
 * `detectFrameworkInDir` alone cannot answer either: `FRAMEWORKS` has no
 * python entry and no generic "plain node process" entry, so both collapse
 * onto the 'static' placeholder. Here:
 *
 * - a node candidate (package.json present) is 'node' exactly when the
 *   framework it matched has a start command, else 'static' — the SAME rule
 *   `detectNodeService` uses for the multiservice scan, so `/detect` and
 *   `/detect-services` can never disagree about one repo;
 * - a python candidate (requirements.txt / pyproject.toml, no package.json)
 *   is handed straight to `detectPythonService` — the web/worker heuristic
 *   (PY_WEB_MARKERS) and the entrypoint search live there and are reused, not
 *   re-implemented. Its `startCmd`/`buildCmd` come back too: for a python repo
 *   the framework-derived `npm run build` is not merely a weak guess, it is
 *   wrong, so the overlay below prefers these;
 * - nothing at all — 'static'/'web', flagged `found: false` so the caller
 *   reports it as a 'fallback', never as a finding.
 */
async function detectRuntimeRoleInDir(
  reader: RepoReader,
  detection: FrameworkDetection,
): Promise<{
  runtime: ServiceRuntime;
  role: ServiceRole;
  /** True when a manifest actually decided this, i.e. it is a finding, not a guess. */
  found: boolean;
  /** python only — the commands `detectPythonService` derived for this tree. */
  python: { buildCmd: string | null; startCmd: string | null } | null;
}> {
  if (await reader.exists('package.json')) {
    return {
      runtime: detection.startCmd === null ? 'static' : 'node',
      role: 'web',
      found: !detection.fromFallback,
      python: null,
    };
  }
  if ((await reader.exists('requirements.txt')) || (await reader.exists('pyproject.toml'))) {
    const svc = await detectPythonService(reader, null, 'app');
    return {
      runtime: svc.runtime,
      role: svc.role,
      found: true,
      python: { buildCmd: svc.buildCmd, startCmd: svc.startCmd },
    };
  }
  return { runtime: 'static', role: 'web', found: false, python: null };
}

/**
 * Reads and parses frostdeploy.json from `reader`'s root. A malformed file
 * (bad JSON or a schema violation) must NEVER fail detection — the deploy
 * pipeline will reject it later with this exact message; here it's surfaced
 * as a warning and detection falls through to guessing, as if the file were
 * absent. An absent file is not a warning at all (`warning: null`).
 */
async function readFrostdeployConfig(
  reader: RepoReader,
): Promise<{ config: FrostdeployConfig | null; warning: string | null }> {
  const raw = await reader.read('frostdeploy.json');
  if (raw === null) return { config: null, warning: null };
  try {
    return { config: parseFrostdeployConfig(raw), warning: null };
  } catch (err) {
    return { config: null, warning: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Overlays a parsed `frostdeploy.json` onto a raw tree-detection guess,
 * field by field, producing the `DetectResult` the wizard consumes plus
 * per-field `sources` provenance.
 *
 * `kind` only ever constrains the *framework* when detection found nothing
 * (`detection.fromFallback`) — a real detected framework always stands,
 * since the file's `kind` agrees with it at deploy time anyway (the file
 * outranks the DB there). `kind: 'node'` has no generic "plain node"
 * framework to fall onto: every FRAMEWORKS entry besides 'static' is a
 * specific guess (express/fastify/koa/nestjs/next/...) this code has zero
 * evidence for, so picking one would be a worse lie than the placeholder —
 * the 'static' placeholder framework is kept, but build/run commands are
 * still overlaid below, and `sources.framework` stays whatever it already
 * was (we didn't actually change the framework value).
 *
 * `runtime`/`role` (QA F-13) are what the wizard must go on instead, and they
 * follow `resolveDeployConfig`'s precedence exactly — `file.runtime`, else the
 * file's `kind`, else the tree (`runtimeDetection`) — so the type the wizard
 * shows before the first deploy is the type the deploy will resolve.
 */
function overlayFrostdeployConfig(
  detection: FrameworkDetection,
  runtimeDetection: Awaited<ReturnType<typeof detectRuntimeRoleInDir>>,
  file: FrostdeployConfig | null,
  configWarning: string | null,
  rootDir: string | null,
  rootDirSource: DetectResult['sources']['rootDir'],
): DetectResult {
  const baseSource: DetectSource = detection.fromFallback ? 'fallback' : 'detected';
  // The tree's own provenance for everything runtime-shaped: a python tree is
  // a real finding even though the framework guess above stayed a fallback.
  const treeSource: DetectSource = runtimeDetection.found ? 'detected' : baseSource;

  let framework = detection.framework;
  let frameworkSource: DetectSource = baseSource;
  if (file?.kind === 'static' && detection.fromFallback) {
    framework = 'static';
    frameworkSource = 'frostdeploy.json';
  }
  // kind === 'node' + fromFallback: framework intentionally left as the
  // 'static' placeholder (see doc comment above) — frameworkSource untouched.

  const buildCmdFromFile = file?.build?.command !== undefined;
  const outputDirFromFile = file?.build?.output !== undefined;
  const startCmdFromFile = file?.run?.command !== undefined;

  // A python tree's own commands outrank the framework-derived ones: for a
  // python repo `npm run build` isn't a weak guess, it's the wrong ecosystem.
  const treeBuildCmd = runtimeDetection.python
    ? runtimeDetection.python.buildCmd
    : detection.buildCmd;
  const treeStartCmd = runtimeDetection.python
    ? runtimeDetection.python.startCmd
    : detection.startCmd;

  // The `?? null`/`?? detection.X` on the "from file" side is defensive, not
  // reachable: `*FromFile` already proved the field is declared (possibly
  // `null` for build.command specifically), so the fallback never fires —
  // it's here so this reads correctly without relying on that proof holding.
  const buildCmd = buildCmdFromFile ? (file?.build?.command ?? null) : treeBuildCmd;
  const outputDir = outputDirFromFile
    ? (file?.build?.output ?? detection.outputDir)
    : detection.outputDir;
  const startCmd = startCmdFromFile ? (file?.run?.command ?? null) : treeStartCmd;

  // Same precedence `resolveDeployConfig` applies at deploy time:
  // file.runtime > file.kind > the tree. A file that declares only
  // `run.command` still pins the runtime — a declared process is not static.
  let runtime: ServiceRuntime;
  let runtimeSource: DetectSource;
  if (file?.runtime !== undefined) {
    runtime = file.runtime;
    runtimeSource = 'frostdeploy.json';
  } else if (file?.kind !== undefined) {
    runtime = file.kind === 'static' ? 'static' : 'node';
    runtimeSource = 'frostdeploy.json';
  } else if (startCmdFromFile) {
    runtime = startCmd === null ? 'static' : 'node';
    runtimeSource = 'frostdeploy.json';
  } else {
    runtime = runtimeDetection.runtime;
    runtimeSource = treeSource;
  }

  // `role` has no `kind` shorthand — it is either declared or the tree's
  // guess ('web' unless the python heuristic says otherwise).
  const roleFromFile = file?.role !== undefined;
  const role: ServiceRole = file?.role ?? runtimeDetection.role;

  const nothingDetected =
    detection.fromFallback &&
    !runtimeDetection.found &&
    file?.kind === undefined &&
    file?.runtime === undefined &&
    file?.role === undefined &&
    file?.build === undefined &&
    file?.run === undefined;

  return {
    framework,
    runtime,
    role,
    buildCmd,
    startCmd,
    outputDir,
    rootDir,
    sources: {
      framework: frameworkSource,
      runtime: runtimeSource,
      role: roleFromFile ? 'frostdeploy.json' : treeSource,
      buildCmd: buildCmdFromFile ? 'frostdeploy.json' : treeSource,
      startCmd: startCmdFromFile ? 'frostdeploy.json' : treeSource,
      outputDir: outputDirFromFile ? 'frostdeploy.json' : baseSource,
      rootDir: rootDirSource,
    },
    configWarning,
    nothingDetected,
  };
}

/**
 * The reader-level half of raw tree detection (no frostdeploy.json awareness
 * — see `detectFrameworkWithConfig` for the config-aware wrapper) — no
 * fetching/cloning of its own, so it's testable directly against a fixture
 * tree wrapped in `fsRepoReader` (see detector-service.test.ts and
 * detector-astro.test.ts). Also reused per-candidate by `detectServicesInDir`
 * for monorepo node/framework candidates, and per-entry by
 * `detectServiceFromConfigEntry` for a `services[]` entry that doesn't fully
 * describe itself.
 */
export async function detectFrameworkInDir(reader: RepoReader): Promise<FrameworkDetection> {
  let deps: Record<string, string> = {};
  let devDeps: Record<string, string> = {};
  let scripts: Record<string, string> = {};

  const pkgContent = await reader.read('package.json');
  if (pkgContent !== null) {
    const pkg = JSON.parse(pkgContent);
    deps = pkg.dependencies ?? {};
    devDeps = pkg.devDependencies ?? {};
    scripts = pkg.scripts ?? {};
  }

  const allDeps = { ...deps, ...devDeps };

  // Priority 1: Check dependencies for framework markers
  const frameworkOrder: Framework[] = [
    'nextjs',
    'nuxt',
    'sveltekit',
    'remix',
    'astro-ssr',
    'astro-static',
    'nestjs',
    'fastify',
    'koa',
    'express',
  ];

  for (const fw of frameworkOrder) {
    const config = FRAMEWORKS[fw];
    if (config.marker && allDeps[config.marker]) {
      // For Astro, distinguish SSR vs Static by checking config
      if (fw === 'astro-ssr' || fw === 'astro-static') {
        const resolved = await resolveAstro(reader);
        return buildResult(resolved);
      }
      return buildResult(fw);
    }
  }

  // Priority 2: Check for config files
  for (const fw of frameworkOrder) {
    const config = FRAMEWORKS[fw];
    for (const cfgFile of config.configFiles) {
      if (await reader.exists(cfgFile)) {
        if (fw === 'astro-ssr' || fw === 'astro-static') {
          const resolved = await resolveAstro(reader);
          return buildResult(resolved);
        }
        return buildResult(fw);
      }
    }
  }

  // Priority 3: Check scripts.start for hints
  if (scripts.start) {
    for (const fw of frameworkOrder) {
      const config = FRAMEWORKS[fw];
      if (config.marker && scripts.start.includes(config.marker)) {
        return buildResult(fw);
      }
    }
  }

  // Fallback: static — nothing matched, this is a placeholder guess, not a
  // finding (fromFallback: true; see FrameworkDetection's doc comment).
  //
  // MS-F1, живой прогон 2026-09-03. `FRAMEWORKS.static` жёстко несёт
  // `buildCmd: 'npm run build'`, и на догадке это предлагалось ЛЮБОМУ
  // каталогу: репозиторию без package.json вовсе и репозиторию, где скрипта
  // `build` нет. Первый же деплой такого проекта падал на
  // `npm error Missing script: "build"` — то есть панель сама себе выдавала
  // команду, которую репозиторий не умеет выполнять.
  //
  // Проверить это ничего не стоило: `scripts` уже прочитан выше, в двадцати
  // строках отсюда, и используется для другой эвристики. Догадка про
  // фреймворк имеет право быть неточной, а вот команда сборки — либо есть в
  // репозитории, либо её нет.
  //
  // `null` пайплайн поддерживает штатно («No build step (build.command =
  // null)»), а `outputDir` оставляем: если результата сборки в нём не
  // окажется, шаг «Verifying build output» скажет об этом прямо — это
  // понятнее, чем отказ npm.
  const fallback = buildResult('static', true);
  if (!scripts.build) fallback.buildCmd = null;
  /**
   * MS-F6, живой прогон MS-2 2026-09-05 — вторая половина того же промаха, что
   * MS-F1 выше.
   *
   * `scripts.start` читается двадцатью строками выше и используется только
   * чтобы УГАДАТЬ фреймворк по маркеру. Не угадали — и каталог с
   * `"start": "node server.js"` объявлялся СТАТИЧЕСКИМ САЙТОМ: `startCmd`
   * оставался `null`, а `detectRuntimeRoleInDir` выводит рантайм ровно из
   * него. Мастер предлагал отдавать такой сервис файлами из `dist/`, деплой
   * доходил до «Build output dist/ is missing or empty» и падал.
   *
   * Между тем `scripts.start` — самое явное, что node-пакет вообще может
   * сказать о том, как себя запускать. Угадывать фреймворк по нему можно и
   * дальше; но раз он ЕСТЬ, то процесс есть, и это не статика — здесь
   * гадания нет вовсе.
   *
   * `outputDir` остаётся `'dist'` и это НЕ забытый хвост: у сервиса с
   * процессом он просто не используется — проверка «Build output … missing»
   * стоит под `runtime === 'static'` (deploy-pipeline.ts). Тип поля
   * невыбираемо строковый по всей цепочке до UI, и обнулять его ради одной
   * подписи в мастере значило бы тронуть куда больше, чем стоит находка.
   */
  if (scripts.start) {
    fallback.startCmd = 'npm start';
  }
  return fallback;
}

/**
 * Drop comments so commented-out configuration cannot be read as active. The
 * `[^:]` guard keeps "https://" inside a string from being treated as the start
 * of a line comment.
 */
export function stripJsComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

/**
 * Static or SSR, decided from the Astro config.
 *
 * This used to substring-match the raw file for the word "adapter", which the
 * starter template's own commented-out "uncomment the node adapter" hint
 * satisfied — a plainly static site (`output: 'static'`, no adapter) was
 * classified as SSR, given a port, and failed trying to install a systemd unit
 * for a process that does not exist.
 *
 * An adapter still means SSR even alongside `output: 'static'`: that is Astro's
 * hybrid setup, where prerendered pages sit next to on-demand routes that need
 * a running server.
 */
export async function resolveAstro(reader: RepoReader): Promise<Framework> {
  for (const cfgFile of FRAMEWORKS['astro-ssr'].configFiles) {
    const content = await reader.read(cfgFile);
    if (content === null) continue;

    const stripped = stripJsComments(content);
    if (/output\s*:\s*['"`](server|hybrid)['"`]/.test(stripped)) return 'astro-ssr';
    if (/\badapter\s*:/.test(stripped)) return 'astro-ssr';
  }
  return 'astro-static';
}

function buildResult(fw: Framework, fromFallback = false): FrameworkDetection {
  const config = FRAMEWORKS[fw];
  return {
    framework: fw,
    buildCmd: config.buildCmd,
    startCmd: config.startCmd,
    outputDir: config.outputDir,
    fromFallback,
  };
}

// ---------------------------------------------------------------------------
// Multi-service detection (spec §10)
// ---------------------------------------------------------------------------

const SKIP_DIRS = new Set(['node_modules']);
const PY_ENTRYPOINTS = ['bot.py', 'main.py', 'app.py'];
const PY_WEB_MARKERS = new Set(['fastapi', 'flask', 'django', 'aiohttp']);
const SERVICE_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const MAX_SERVICE_NAME_LEN = 32;

async function hasManifest(reader: RepoReader): Promise<boolean> {
  return (
    (await reader.exists('package.json')) ||
    (await reader.exists('requirements.txt')) ||
    (await reader.exists('pyproject.toml'))
  );
}

/**
 * Turn a candidate directory name into a valid service name (mirrors
 * `SERVICE_NAME_RE`/`MAX_NAME_LEN` in service-service.ts): lowercase,
 * anything outside [a-z0-9-] becomes '-', leading hyphens stripped (the
 * regex requires an alnum first character), truncated to 32 chars. Falls
 * back to 'svc' if that leaves nothing usable.
 */
export function sanitizeServiceName(raw: string): string {
  const lowered = raw.toLowerCase().replace(/[^a-z0-9-]/g, '-');
  const noLeadingHyphens = lowered.replace(/^-+/, '');
  const truncated = noLeadingHyphens.slice(0, MAX_SERVICE_NAME_LEN).replace(/-+$/, '');
  return SERVICE_NAME_RE.test(truncated) ? truncated : 'svc';
}

/**
 * Package names referenced by a python candidate, lower-cased, pulled from
 * `requirements.txt` lines and/or a `pyproject.toml` `[project] dependencies`
 * array. Deliberately not a real requirements/TOML parser — just enough to
 * pull the bare package name off the front of each entry (before
 * `==`/`>=`/`[extras]`/`; marker`/inline whitespace) for the web/worker
 * heuristic below.
 */
async function parsePythonDeps(reader: RepoReader): Promise<Set<string>> {
  const deps = new Set<string>();
  const nameFrom = (spec: string): string =>
    (spec.split(/[=<>!~;[\s]/)[0] ?? '').trim().toLowerCase();

  const reqContent = await reader.read('requirements.txt');
  if (reqContent !== null) {
    for (const rawLine of reqContent.split('\n')) {
      const line = (rawLine.split('#')[0] ?? '').trim();
      if (!line || line.startsWith('-')) continue;
      const name = nameFrom(line);
      if (name) deps.add(name);
    }
  }

  const pyprojectContent = await reader.read('pyproject.toml');
  if (pyprojectContent !== null) {
    const depsBlock = pyprojectContent.match(/dependencies\s*=\s*\[([\s\S]*?)\]/);
    if (depsBlock) {
      const items = (depsBlock[1] ?? '').match(/"([^"]*)"|'([^']*)'/g) ?? [];
      for (const item of items) {
        const name = nameFrom(item.slice(1, -1));
        if (name) deps.add(name);
      }
    }
  }

  return deps;
}

async function detectPythonService(
  reader: RepoReader,
  rootDirRel: string | null,
  name: string,
): Promise<DetectedService> {
  const deps = await parsePythonDeps(reader);
  const role: ServiceRole = [...deps].some((d) => PY_WEB_MARKERS.has(d)) ? 'web' : 'worker';

  let entry: string = PY_ENTRYPOINTS[1]!;
  for (const candidate of PY_ENTRYPOINTS) {
    if (await reader.exists(candidate)) {
      entry = candidate;
      break;
    }
  }

  return {
    name,
    runtime: 'python',
    role,
    rootDir: rootDirRel,
    buildCmd: null,
    startCmd: `.venv/bin/python ${entry}`,
    outputDir: null,
  };
}

async function detectNodeService(
  reader: RepoReader,
  rootDirRel: string | null,
  name: string,
): Promise<DetectedService> {
  const result = await detectFrameworkInDir(reader);
  return {
    name,
    // Mirrors createProject's kind derivation (project-service.ts): a
    // framework with no start command has no process to run — static.
    runtime: result.startCmd === null ? 'static' : 'node',
    role: 'web',
    rootDir: rootDirRel,
    buildCmd: result.buildCmd,
    startCmd: result.startCmd,
    outputDir: result.outputDir,
    framework: result.framework,
  };
}

async function detectServiceForCandidate(
  reader: RepoReader,
  rootDirRel: string | null,
): Promise<DetectedService> {
  const name = rootDirRel === null ? 'app' : sanitizeServiceName(rootDirRel);
  if (await reader.exists('package.json')) {
    return detectNodeService(reader, rootDirRel, name);
  }
  return detectPythonService(reader, rootDirRel, name);
}

/**
 * Ordering weight for a non-root detected service. Lower sorts first.
 *
 * The wizard (new-project.tsx) locks row 0 of the detected-services list as
 * the project's primary — it becomes the project's own 'app' service. Before
 * this, candidates were left in plain alphabetical directory-name order, so
 * an FNO-shaped repo (`telegram-bot/` + `website/`) locked the Python
 * *worker* in as the primary just because 't' < 'w' — the opposite of what
 * an owner wants (the web service is normally the "project", the worker a
 * satellite). Ranking role/runtime ahead of directory name fixes that: a
 * long-running web service — Node first (most commonly the intended
 * frontend/API), then Python web, then static sites — always outranks a
 * worker.
 */
function servicePriority(s: DetectedService): number {
  if (s.role === 'web' && s.runtime === 'node') return 0;
  if (s.role === 'web' && s.runtime === 'python') return 1;
  if (s.role === 'web' && s.runtime === 'static') return 2;
  return 3; // workers
}

/**
 * The reader-level half of `detectProjectServices` — no fetching/cloning of
 * its own, testable directly against a fixture tree wrapped in
 * `fsRepoReader` (detector-service.test.ts). Candidates are the repo root
 * plus top-level directories carrying their own manifest (`package.json` |
 * `requirements.txt` | `pyproject.toml`); `node_modules`, `.git` and other
 * hidden directories are never treated as candidates. A root manifest with no
 * subdirectory candidates collapses to today's single 'app' service (rootDir:
 * null) rather than a one-element multi-service list.
 *
 * Non-root candidates are ordered by `servicePriority` (web-node, web-python,
 * static, then workers), stable within each group by directory name — so the
 * wizard's row-0-is-primary rule (new-project.tsx) locks in a web service,
 * never a worker, whenever one is present. The root candidate (if any) is
 * always first overall: it's the repo's own top-level manifest, the closest
 * thing to an explicit "this is the project" signal.
 */
export async function detectServicesInDir(reader: RepoReader): Promise<DetectedService[]> {
  const rootHasManifest = await hasManifest(reader);

  const rootEntries = await reader.list('');
  const dirNames = rootEntries
    .filter((entry) => entry.type === 'dir')
    .map((entry) => entry.name)
    .filter((name) => !name.startsWith('.') && !SKIP_DIRS.has(name));

  const hasManifestFlags = await Promise.all(
    dirNames.map((name) => hasManifest(scopedReader(reader, name))),
  );
  const subdirNames = dirNames.filter((_, i) => hasManifestFlags[i]).sort();

  if (subdirNames.length === 0) {
    return rootHasManifest ? [await detectServiceForCandidate(reader, null)] : [];
  }

  // subdirNames is already alphabetical; Array#sort is stable (ES2019+), so
  // sorting by priority below keeps candidates alphabetical within each
  // priority group.
  const subServicesInAlphaOrder = await Promise.all(
    subdirNames.map((name) => detectServiceForCandidate(scopedReader(reader, name), name)),
  );
  const subServices = [...subServicesInAlphaOrder].sort(
    (a, b) => servicePriority(a) - servicePriority(b),
  );

  const services: DetectedService[] = [];
  if (rootHasManifest) {
    services.push(await detectServiceForCandidate(reader, null));
  }
  services.push(...subServices);
  return services;
}

/**
 * Detects `repoUrl`'s services (spec §10) over the GitHub Contents API —
 * `detectServicesWithConfig` reads frostdeploy.json first and falls back to
 * `detectServicesInDir`'s tree scan when the file is silent (or malformed;
 * see `detectServicesWithConfig`'s doc comment for the warning tradeoff).
 */
export async function detectProjectServices(
  repoUrl: string,
  branch?: string,
  pat?: string,
): Promise<DetectedService[]> {
  if (!GITHUB_URL_RE.test(repoUrl)) {
    throw new InvalidRepoUrlError(
      'Invalid repository URL: only public GitHub HTTPS URLs are supported',
    );
  }
  const reader = githubRepoReader(repoUrl, branch, pat);
  return detectServicesWithConfig(reader);
}

/**
 * The reader-level half of `detectProjectServices` — testable directly
 * against a fixture tree wrapped in `fsRepoReader`. `services[]` in
 * frostdeploy.json is authoritative for the project's topology (spec:
 * файл > БД > автодетект): when present, each entry is turned into a
 * `DetectedService` straight from the file (falling back to tree detection
 * only for fields the entry itself doesn't declare) instead of guessing at
 * candidate directories.
 *
 * A malformed file (bad JSON / schema violation) is treated the same as an
 * absent one — falls through to `detectServicesInDir`'s tree scan. This
 * endpoint's response shape (`{ services: DetectedService[] }`) has no field
 * for a warning; `/detect` (this repo's other detection endpoint, backed by
 * `detectFrameworkWithConfig`) is what surfaces `configWarning` to the
 * wizard, so a malformed file is never silently swallowed everywhere at once.
 */
export async function detectServicesWithConfig(reader: RepoReader): Promise<DetectedService[]> {
  // Same finding-I-1 guard as detectFrameworkWithConfig above, against this
  // (already unscoped — detectProjectServices never applies a rootDir)
  // reader's root.
  await reader.ensureRootExists?.();
  const { config: file } = await readFrostdeployConfig(reader);
  if (file?.services && file.services.length > 0) {
    return Promise.all(file.services.map((entry) => detectServiceFromConfigEntry(reader, entry)));
  }
  return detectServicesInDir(reader);
}

/**
 * Turns one `services[]` entry from frostdeploy.json into a `DetectedService`
 * — the file's own fields win outright; tree detection (scoped to the
 * entry's `rootDir`) only fills in whatever the entry leaves unsaid. Skips
 * the tree scan entirely when the entry already fully describes itself (a
 * process service with both `build.command` and `run.command` given; a
 * static service with `build.command` and `build.output` given, since
 * `run` is not a valid field on a static entry per the schema) — no reason
 * to hit the reader for fields the file already answers.
 */
async function detectServiceFromConfigEntry(
  reader: RepoReader,
  entry: ServiceEntry,
): Promise<DetectedService> {
  const rootDir = entry.rootDir ?? null;
  const buildCmdDeclared = entry.build?.command !== undefined;
  const outputDeclared = entry.build?.output !== undefined;
  const runCmdDeclared = entry.run?.command !== undefined;

  const fullySelfDescribed =
    entry.runtime === 'static'
      ? buildCmdDeclared && outputDeclared
      : buildCmdDeclared && runCmdDeclared;

  const detected = fullySelfDescribed
    ? null
    : await detectFrameworkInDir(scopedReader(reader, rootDir));

  return {
    name: entry.name,
    runtime: entry.runtime,
    role: entry.role ?? 'web',
    rootDir,
    buildCmd: buildCmdDeclared ? (entry.build?.command ?? null) : (detected?.buildCmd ?? null),
    startCmd: runCmdDeclared ? (entry.run?.command ?? null) : (detected?.startCmd ?? null),
    outputDir: entry.build?.output ?? detected?.outputDir ?? null,
    fromConfig: true,
  };
}
