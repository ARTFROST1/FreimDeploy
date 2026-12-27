/**
 * E2E pipeline test with REAL side effects in a tmpdir:
 * real git repo, real rsync, real symlink swap, real env file.
 * Only systemctl/sudo/curl are PATH-stubbed (recorded to a call log).
 *
 * This is exactly the layer v1 never tested — all 18 production bugs
 * lived below the mocks.
 */
import { envFrameStubPrelude } from './build-helper-stub.js';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';

// Floor for the tests in this file that carry no budget of their own. Most of
// the heavy ones already pass an explicit 30/60/90s (which still wins over
// this), but the rest ran on vitest's default 5s and passed only because they
// finish in 1-4s standalone — under full-suite parallel load that margin is
// gone, and the failure reads as a hang rather than "the box was busy".
vi.setConfig({ testTimeout: 30_000 });
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  readFileSync,
  existsSync,
  chmodSync,
  readlinkSync,
  readdirSync,
  realpathSync,
  statSync,
  lstatSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import * as schema from '@fd/db';
import { servers, projects, services, deployments, deploymentLogs } from '@fd/db';
import type { DbClient } from '@fd/db';
import { resolve } from 'node:path';
import { journalTailHeader, journalTailFooter, JOURNAL_TAIL_LINES } from '@fd/shared';
import { handleDeployJob, type PipelineDeps } from '../deploy-pipeline.js';
import { deriveUnixUser } from '../unix-user.js';
import { setSetting } from '../../services/settings-service.js';
import { setProjectEnvVars, getDecryptedEnvVars } from '../../services/project-service.js';
import { enqueueDeploy, claimNextJob, completeJob } from '../../queue/job-queue.js';
import {
  requestCancel,
  registerDeploy,
  isRegistered,
  _clearRegistry,
} from '../../queue/cancel-registry.js';

/**
 * Хук съёмки превью (§3.12, автоматика 2026-09-04) подменён на весь файл —
 * и это не только ради блока «съёмка превью после деплоя» ниже.
 *
 * Настоящий `captureProjectScreenshotAfterDeploy` ставит `setTimeout` на
 * полминуты; в тестах он всё равно кончился бы ничем (браузера на раннере
 * нет), но каждый успешный деплой этого файла оставлял бы за собой висящий
 * таймер. Подмена делает вызов наблюдаемым И бесследным.
 *
 * `vi.hoisted` — потому что фабрику `vi.mock` поднимает выше объявлений
 * модуля: обычный `const` был бы в TDZ к моменту импорта пайплайна.
 */
const { screenshotHookCalls } = vi.hoisted(() => ({ screenshotHookCalls: [] as string[] }));
vi.mock('../../services/screenshot-scheduler.js', () => ({
  captureProjectScreenshotAfterDeploy: (_db: unknown, projectId: string) => {
    screenshotHookCalls.push(projectId);
  },
}));

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
// Needed by the env-change block below, which stores its vars through the REAL
// project-service (encrypt/decrypt included) instead of a stubbed getEnvVars.
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

let base: string;
let stubDir: string;
let callLog: string;
let caddyConfigFile: string;
let originRepo: string;
let savedPath: string;
let savedUnitDir: string | undefined;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function makeStub(name: string, body: string): void {
  const path = join(stubDir, name);
  writeFileSync(path, `#!/bin/bash\necho "${name} $@" >> "${callLog}"\n${body}\n`);
  chmodSync(path, 0o755);
}

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'fd-e2e-'));
  stubDir = join(base, 'bin');
  callLog = join(base, 'calls.log');
  caddyConfigFile = join(base, 'caddy-applied.json');
  mkdirSync(stubDir, { recursive: true });
  writeFileSync(callLog, '');

  // sudo: drop the sudo, run the rest (so `sudo tee`/`sudo systemctl` work)
  makeStub('sudo', 'exec "$@"');
  // Stand-in for the root-owned validating helper (scripts/fd-install-unit).
  // The real one hardcodes /etc/systemd/system on purpose, so the suite points
  // FD_UNIT_HELPER at this stub, which honours FD_UNIT_DIR instead.
  makeStub(
    'fd-install-unit',
    'if [ "$1" = "--remove" ]; then rm -f "$FD_UNIT_DIR/$2.service"; exit 0; fi\n' +
      'mkdir -p "$FD_UNIT_DIR"\ncat > "$FD_UNIT_DIR/$1.service"\nexit 0',
  );
  // FD_STUB_FAIL_USERADD makes the CREATE form (one argument) fail the way the
  // real helper did on a host whose /etc is read-only — see the build-isolation
  // describe block below.
  // FD_STUB_LOCK_ON_OWN воспроизводит главное следствие настоящей передачи
  // владения: пока каталог релиза принадлежит сборщику (0750 fd-<project>),
  // ПАНЕЛЬ в него не заглядывает. Тесты идут не от root и uid поменять не могут,
  // поэтому тот же эффект достигается снятием прав у самого владельца — для
  // кода панели это неотличимо: ENOENT/EACCES там же, где на сервере.
  //
  // Без этого весь класс ошибок «панель читает дерево во время изоляции» тесты
  // не видели: мок executor'а прав не проверяет, и деплой, который на настоящем
  // сервере не проходил ни разу, здесь был зелёным.
  //
  // --grant моделируется зеркально и по той же схеме «группа → владелец»:
  // настоящий хелпер делает `chmod -R g+rwX <shared>`, то есть открывает
  // сборщику каталог shared/, где лежат кэши пакетных менеджеров и HOME сборки.
  // Здесь то же право возвращается владельцу. Тест, который заранее закрывает
  // shared/ (см. «даёт сборщику доступ к shared/…»), без этого вызова падает —
  // ровно как падал живой деплой с `npm error code EACCES … syscall stat`.
  makeStub(
    'fd-create-user',
    'if [ -n "$FD_STUB_FAIL_USERADD" ] && [ "$#" = "1" ]; then\n' +
      '  echo "useradd: cannot lock /etc/passwd; try again later." >&2; exit 1\n' +
      'fi\n' +
      // Настоящий `--build-reclaim` делает `chown -R` + `chmod -R g+rX`, то есть
      // возвращает панели ВЕСЬ подкаталог, а не только его верхний уровень. Тесты
      // идут одним uid, поэтому то же моделируется рекурсивным `u+rwX`. Это и есть
      // единственный способ проверить разовую миграцию кэша, оставшегося от
      // багованной версии во владении сборщика (см. блок про 0000 ниже): без
      // рекурсии закрытый каталог внутри .cache так и остался бы закрытым.
      'if [ "$1" = "--build-reclaim" ] && [ -e "$3" ]; then chmod -R u+rwX "$3"; fi\n' +
      'if [ -n "$FD_STUB_LOCK_ON_OWN" ]; then\n' +
      '  if [ "$1" = "--build-own" ]; then echo "$3" > "$FD_STUB_LOCK_DIR"; chmod 0000 "$3"; fi\n' +
      '  if [ "$1" = "--build-reclaim" ]; then chmod 0755 "$3"; : > "$FD_STUB_LOCK_DIR"; fi\n' +
      '  if [ "$1" = "--grant" ]; then chmod -R u+rwX "$4"; fi\n' +
      'fi\n' +
      'exit 0',
  );
  // Stand-in for scripts/fd-run-build: `fd-run-build --env-stdin <user> <cwd>`
  // with the ENV FRAME and the script on stdin (QA F-2 — значения переменных
  // больше не едут в argv, потому что sudo пишет свою argv в journald). Runs
  // the script as the current user instead of dropping privileges, which is
  // all the pipeline-level assertions need.
  //
  // Кадр разбирается тем же способом, что и в настоящем хелпере: заголовок
  // `FD-ENV-V1 <count>` строкой, дальше ровно count записей `NAME=VALUE`,
  // разделённых NUL, дальше — сам скрипт. Разобранное окружение пишется в
  // callLog отдельной строкой `fd-run-build-env <cwd> <pairs…>`: это
  // единственный взгляд тестов на окружение сборки, не отфильтрованный
  // редактором логов.
  // Под FD_STUB_LOCK_ON_OWN права возвращаются на время сборки и снимаются
  // снова после неё: тесты идут одним uid, а на сервере доступ есть у сборщика
  // и нет у панели. Так эта разница моделируется в пределах одного пользователя.
  //
  // Открывается именно тот каталог, который закрыл --build-own (его путь лежит
  // в $FD_STUB_LOCK_DIR), а не cwd: у монорепо-сервиса cwd — это
  // <release>/<rootDir>, и chmod по нему упирается в закрытого родителя.
  makeStub(
    'fd-run-build',
    // --build-kill <user>: task П2 (закалка), закрывает ROADMAP §3.10. Стаб
    // не убивает ничего по-настоящему (тесты не заводят реальных
    // fd-<project> учёток) — он лишь подтверждает, что пайплайн ЗОВЁТ verb
    // на отмене, тем же callLog, что и остальные хелперы.
    'if [ "$1" = "--build-kill" ]; then exit 0; fi\n' +
      envFrameStubPrelude(callLog) +
      'D="$2"\n' +
      'L=""\n' +
      'if [ -n "$FD_STUB_LOCK_ON_OWN" ] && [ -s "$FD_STUB_LOCK_DIR" ]; then\n' +
      '  L="$(cat "$FD_STUB_LOCK_DIR")"; chmod 0755 "$L"\n' +
      'fi\n' +
      'cd "$D" || exit 1\n' +
      'shift 2\n' +
      'env ${ENVP[@]+"${ENVP[@]}"} "$@" bash; rc=$?\n' +
      'if [ -n "$L" ]; then chmod 0000 "$L"; fi\n' +
      'exit $rc',
  );
  // systemctl stub. FD_STUB_FAIL_RESTART=<service> makes `restart <service>`
  // exit non-zero, to exercise the restart-failure rollback (AUDIT T1.3).
  // `show ... -p ActiveState,SubState,NRestarts --value` (unitProps, used by
  // the worker healthcheck) reports a healthy, non-crash-looping unit —
  // unless FD_STUB_DEAD_WORKER=1, which makes it report a unit that died
  // right after the restart (§3.38а: the case where the journal tail is the
  // only thing that can say WHY).
  makeStub(
    'systemctl',
    'if [ "$1" = "is-active" ]; then echo active; exit 0; fi\n' +
      'if [ "$1" = "show" ] && [ -n "$FD_STUB_DEAD_WORKER" ]; then printf "NRestarts=0\\nActiveState=failed\\nSubState=dead\\n"; exit 0; fi\n' +
      'if [ "$1" = "show" ]; then printf "NRestarts=0\\nActiveState=active\\nSubState=running\\n"; exit 0; fi\n' +
      'if [ "$1" = "restart" ] && [ -n "$FD_STUB_FAIL_RESTART" ] && [ "$2" = "$FD_STUB_FAIL_RESTART" ]; then echo "restart failed" >&2; exit 1; fi\n' +
      'exit 0',
  );
  // journalctl stub (§3.38а). macOS has no journalctl at all, so without this
  // the tail read would only ever exercise the "недоступен" branch. Prints one
  // recognisable crash line, exactly the shape of the live 30.08 failure.
  makeStub(
    'journalctl',
    'printf "Aug 30 15:42:01 host %s[1]: Error: ENOENT mkdir website/data/drafts\\n" "$2"\nexit 0',
  );
  // curl is also how applyCaddyConfig POSTs the rendered config (via stdin,
  // `--data-binary @-`) — capture it so tests can assert on the actual JSON
  // Caddy would have loaded, not just that a call happened. The healthcheck
  // curl call carries no stdin (immediate EOF, empty write); it always runs
  // before the proxy step's real write, so the file is left holding the
  // latest applied config.
  makeStub(
    'curl',
    `# applyCaddyConfig просит у curl код ответа через -w '%{http_code}' и читает его
# со stdout (QA E-6/F-30: прежний -sf выбрасывал тело с ПРИЧИНОЙ отказа).
# Заглушка обязана это эмулировать, иначе code окажется пустым и деплой «упадёт»
# на ровном месте. Флаг ставим ПЕРВЫМ проходом, но stdin читаем ДО того, как
# что-то печатать: конфиг приходит именно туда, и тесты его потом проверяют.
want_code=""
for a in "$@"; do case "$a" in *http_code*) want_code=1 ;; esac; done
cat > ${JSON.stringify(caddyConfigFile)} 2>/dev/null
[ -n "$want_code" ] && printf 200
exit 0`,
  );

  savedPath = process.env.PATH!;
  process.env.PATH = `${stubDir}:${savedPath}`;
  savedUnitDir = process.env.FD_UNIT_DIR;
  process.env.FD_UNIT_DIR = join(base, 'units');
  process.env.FD_UNIT_HELPER = join(stubDir, 'fd-install-unit');
  process.env.FD_SYSTEMCTL_HELPER = 'systemctl';
  process.env.FD_USER_HELPER = join(stubDir, 'fd-create-user');
  // Куда --build-own записывает закрытый каталог, чтобы fd-run-build знал, что
  // именно открывать на время сборки (см. оба стаба выше).
  process.env.FD_STUB_LOCK_DIR = join(base, 'locked-dir');
  writeFileSync(process.env.FD_STUB_LOCK_DIR, '');
  mkdirSync(join(base, 'units'), { recursive: true });

  // Origin repo the pipeline clones/fetches from
  originRepo = join(base, 'origin');
  mkdirSync(originRepo);
  git(originRepo, 'init', '-b', 'main');
  git(originRepo, 'config', 'user.email', 'test@test');
  git(originRepo, 'config', 'user.name', 'test');
});

afterAll(() => {
  process.env.PATH = savedPath;
  if (savedUnitDir === undefined) delete process.env.FD_UNIT_DIR;
  else process.env.FD_UNIT_DIR = savedUnitDir;
  delete process.env.FD_UNIT_HELPER;
  delete process.env.FD_SYSTEMCTL_HELPER;
  delete process.env.FD_USER_HELPER;
  delete process.env.FD_STUB_LOCK_DIR;
  rmSync(base, { recursive: true, force: true });
});

function commitFiles(files: Record<string, string>, message: string): string {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(originRepo, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
  git(originRepo, 'add', '-A');
  git(originRepo, 'commit', '-m', message, '--allow-empty');
  return git(originRepo, 'rev-parse', 'HEAD');
}

function createDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

interface TestCtx {
  db: DbClient;
  deps: PipelineDeps;
  events: Array<{ type: string; message?: string; error?: string; deploymentId?: string }>;
  projectId: string;
  baseDir: string;
}

/**
 * `runUser` по умолчанию — текущий пользователь: юнит здесь только пишется
 * стабом, никогда не стартует, а явная колонка делает результат независимым от
 * провижининга учёток. `runUser: null` — это ПРОЕКТ, СОЗДАННЫЙ ДО QA F-22: ни
 * `unix_user`, ни `run_user`, то есть ровно то состояние, в котором проекты
 * живут на стенде 148.253.209.181, и в котором пайплайн раньше подставлял
 * `frostdeploy` (см. describe «per-site runtime user»).
 */
function setup(kind: 'static' | 'node', name: string, opts?: { runUser?: string | null }): TestCtx {
  const db = createDb();
  const events: TestCtx['events'] = [];
  const baseDir = join(base, 'apps', name);

  db.insert(servers)
    .values({ id: 'srv1', name: 'test-server', host: '127.0.0.1', isLocal: true, status: 'online' })
    .onConflictDoNothing()
    .run();
  db.insert(projects)
    .values({
      id: `p-${name}`,
      name,
      serverId: 'srv1',
      repoUrl: 'https://github.com/test/repo',
      kind,
      baseDir,
      serviceName: `fd-${name}`,
      runUser: opts && 'runUser' in opts ? opts.runUser : null,
    })
    .run();

  // Pre-seed src as a clone of the local origin (ensureSource then just fetches)
  mkdirSync(baseDir, { recursive: true });
  execFileSync('git', ['clone', originRepo, join(baseDir, 'src')], { encoding: 'utf8' });

  const deps: PipelineDeps = {
    db,
    resolvePrivateKey: async () => {
      throw new Error('not used for local');
    },
    getEnvVars: () => [{ key: 'SECRET_TOKEN', value: 'v"al\\ue' }],
    getRepoCredentials: async () => undefined,
    onEvent: (_pid, e) => events.push(e as never),
  };

  return { db, deps, events, projectId: `p-${name}`, baseDir };
}

async function deploy(ctx: TestCtx, sha: string, force = false) {
  const { deploymentId } = enqueueDeploy(ctx.db, {
    projectId: ctx.projectId,
    serverId: 'srv1',
    sha,
    commitMsg: null,
    triggeredBy: 'manual',
    force,
  });
  const job = claimNextJob(ctx.db)!;
  expect(job).toBeTruthy();
  // The worker loop normally completes the job — mirror that here
  try {
    await handleDeployJob(ctx.deps, job);
    completeJob(ctx.db, job.id);
  } catch (err) {
    completeJob(ctx.db, job.id, err instanceof Error ? err.message : String(err));
    throw err;
  }
  return deploymentId;
}

/**
 * Same as `deploy()`, but hands back the in-flight promise instead of awaiting
 * it — the only way to do something (cancel) WHILE the deploy is running, since
 * the harness drives the worker loop inline.
 */
function startDeploy(ctx: TestCtx, sha: string): { deploymentId: string; done: Promise<void> } {
  const { deploymentId } = enqueueDeploy(ctx.db, {
    projectId: ctx.projectId,
    serverId: 'srv1',
    sha,
    commitMsg: null,
    triggeredBy: 'manual',
    force: false,
  });
  const job = claimNextJob(ctx.db)!;
  expect(job).toBeTruthy();
  const done = (async () => {
    try {
      await handleDeployJob(ctx.deps, job);
      completeJob(ctx.db, job.id);
    } catch (err) {
      completeJob(ctx.db, job.id, err instanceof Error ? err.message : String(err));
      throw err;
    }
  })();
  return { deploymentId, done };
}

function deployLog(ctx: TestCtx, deploymentId: string): string {
  return ctx.db
    .select()
    .from(deploymentLogs)
    .where(eq(deploymentLogs.deploymentId, deploymentId))
    .all()
    .map((r) => r.chunk)
    .join('\n');
}

/** Block until `needle` shows up in the live deploy log (or give up loudly). */
async function waitForLog(
  ctx: TestCtx,
  deploymentId: string,
  needle: string,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (deployLog(ctx, deploymentId).includes(needle)) return;
    if (Date.now() > deadline) {
      throw new Error(
        `Timed out waiting for ${JSON.stringify(needle)} in the deploy log:\n` +
          deployLog(ctx, deploymentId),
      );
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** The full Caddy config JSON from the most recent applyCaddyConfig() call. */
function readAppliedCaddyConfig(): Record<string, unknown> {
  return JSON.parse(readFileSync(caddyConfigFile, 'utf8')) as Record<string, unknown>;
}

type Subroute = { match?: Array<{ path?: string[] }>; handle: Array<{ handler: string }> };

/** Subroutes of the route matching `domain` in an applied config, in order. */
function siteSubroutes(config: Record<string, unknown>, domain: string): Subroute[] {
  const routes = (
    ((config.apps as Record<string, unknown>).http as Record<string, unknown>).servers as Record<
      string,
      unknown
    >
  ).main as Record<string, unknown>;
  const route = (routes.routes as Array<Record<string, unknown>>).find((r) => {
    const match = r.match as Array<{ host?: string[] }> | undefined;
    return match?.[0]?.host?.includes(domain);
  });
  if (!route) return [];
  const handle = route.handle as Array<Record<string, unknown>>;
  if (handle[0]?.handler !== 'subroute') return [];
  return handle[0].routes as Subroute[];
}

/**
 * Handler chain (encode/file_server/reverse_proxy/...) of the subroute that
 * actually SERVES `domain`, or [] if the domain has no route.
 *
 * Found by looking for the terminating handler rather than taking subroute 0: a
 * site that declares `assets` puts the shared middleware first and the app last,
 * so index 0 is no longer the one that answers.
 */
function siteHandlers(config: Record<string, unknown>, domain: string): Array<{ handler: string }> {
  const subroutes = siteSubroutes(config, domain);
  const serving = subroutes.find((s) =>
    s.handle.some((h) => h.handler === 'reverse_proxy' || h.handler === 'file_server'),
  );
  return serving?.handle ?? [];
}

describe('deploy pipeline E2E (static)', () => {
  let ctx: TestCtx;
  let sha: string;

  beforeEach(() => {
    sha = commitFiles(
      {
        'index.src.txt': 'hello obrazz',
        'frostdeploy.json': JSON.stringify({
          kind: 'static',
          build: {
            command: 'mkdir -p dist && cp index.src.txt dist/index.html && echo BUILT',
            output: 'dist',
            install: 'none',
          },
        }),
      },
      'static site',
    );
    ctx = setup('static', `static-${Date.now()}`);
  });

  /**
   * §3.9. Шина адресуется по `projectId`, поэтому каждое событие обязано
   * называть СВОЙ деплой — иначе консоль очередного деплоя закрывается на
   * терминальном событии соседнего (`tailUntilTerminal` в
   * `server/src/routes/deploys.ts`). Проверяется на ВСЕХ событиях подряд, а
   * не на терминальном: поле ставит один `emit` пайплайна, и вся ценность
   * именно в том, что забыть его негде.
   */
  it('называет свой deploymentId в КАЖДОМ событии шины (§3.9)', async () => {
    const deploymentId = await deploy(ctx, sha);

    expect(ctx.events.length).toBeGreaterThan(5);
    expect(new Set(ctx.events.map((e) => e.deploymentId))).toEqual(new Set([deploymentId]));
    // Терминальное событие — тоже (именно на нём консоль закрывается).
    expect(ctx.events.at(-1)).toMatchObject({ type: 'complete', deploymentId });
  });

  it('deploys: release dir, atomic current symlink, env 0600, success row', async () => {
    const deploymentId = await deploy(ctx, sha);

    // Release exists and current points at it
    const current = readlinkSync(join(ctx.baseDir, 'current'));
    expect(current).toContain('/releases/');
    expect(readFileSync(join(current, 'dist', 'index.html'), 'utf8')).toBe('hello obrazz');

    // Shell chain with && executed (v1 whitespace-split would break this)
    const logRows = ctx.db
      .select()
      .from(deploymentLogs)
      .where(eq(deploymentLogs.deploymentId, deploymentId))
      .all();
    expect(logRows.map((r) => r.chunk).join('\n')).toContain('BUILT');

    // Shared env: mode 600, escaped value, linked into release
    const envPath = join(ctx.baseDir, 'shared', '.env');
    expect(statSync(envPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(envPath, 'utf8')).toContain('SECRET_TOKEN="v\\"al\\\\ue"');
    expect(readFileSync(join(current, '.env'), 'utf8')).toContain('SECRET_TOKEN');

    // No systemd unit for static kind
    expect(existsSync(join(base, 'units', `fd-${ctx.projectId.slice(2)}.service`))).toBe(false);

    const dep = ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get();
    expect(dep?.status).toBe('success');
    const proj = ctx.db.select().from(projects).where(eq(projects.id, ctx.projectId)).get();
    expect(proj?.status).toBe('active');
    expect(proj?.currentSha).toBe(sha);
    expect(proj?.port).toBeNull();
  });

  it('leaves a docroot the web server can read, even under the panel umask', async () => {
    // The panel's unit sets UMask=0027 so its SQLite DB and secrets are never
    // world-readable (audit H-1). Everything a deploy creates inherits it, and
    // Caddy runs as its OWN account — so on the live host a correctly deployed
    // static site answered 403: `sudo -u caddy test -r .../index.html` → EACCES.
    const savedUmask = process.umask(0o027);
    try {
      const restrictive = setup('static', `umask-${Date.now()}`);
      await deploy(restrictive, sha);

      const current = readlinkSync(join(restrictive.baseDir, 'current'));
      const docroot = join(current, 'dist');
      // o+rX on what is served...
      expect(statSync(docroot).mode & 0o005).toBe(0o005);
      expect(statSync(join(docroot, 'index.html')).mode & 0o004).toBe(0o004);
      // ...o+X on the way to it: traversable, still not listable.
      for (const dir of [restrictive.baseDir, join(restrictive.baseDir, 'releases'), current]) {
        expect(statSync(dir).mode & 0o001).toBe(0o001);
        expect(statSync(dir).mode & 0o004).toBe(0);
      }
      // The secret the umask was added to protect is untouched.
      expect(statSync(join(restrictive.baseDir, 'shared', '.env')).mode & 0o777).toBe(0o600);
    } finally {
      process.umask(savedUmask);
    }
  }, 30_000);

  it('skips when the SHA is already deployed AND the project is healthy', async () => {
    await deploy(ctx, sha);
    await deploy(ctx, sha);
    expect(ctx.events.some((e) => e.message?.includes('skipping build'))).toBe(true);
  });

  /**
   * DEP-F3, живой прогон 2026-09-03. Пропуск объяснялся ТОЛЬКО событием шины,
   * поэтому в БД оседал `success` с пустым логом, нулевой длительностью и
   * `startedAt = null` — успех, внутри которого нет ни слова. Отличить его от
   * очень быстрой сборки было не по чему (я и сам на этом ошибся, готовя
   * DEP-9). Соседняя ветка того же `if` всегда писала строку через `onLog`.
   */
  it('пропущенный деплой оставляет строку в ЛОГЕ, а не только в живом потоке', async () => {
    await deploy(ctx, sha);
    await deploy(ctx, sha);

    const rows = ctx.db
      .select()
      .from(deployments)
      .where(eq(deployments.projectId, ctx.projectId))
      .all();
    const skipped = rows.find((r) => r.durationMs === 0);
    expect(skipped).toBeDefined();
    expect(skipped!.status).toBe('success');
    // Именно в deployment_logs — то есть переживёт закрытую вкладку.
    expect(deployLog(ctx, skipped!.id)).toContain('Already deployed');
    // И строка не выглядит завершившейся, ни разу не начавшись.
    expect(skipped!.startedAt).not.toBeNull();
  });

  it('re-deploys the same SHA when the project is not active (recovery, T2.10)', async () => {
    await deploy(ctx, sha);
    // Simulate a crashed/broken service: same SHA, but status is no longer active.
    ctx.db.update(projects).set({ status: 'error' }).where(eq(projects.id, ctx.projectId)).run();
    ctx.events.length = 0;

    await deploy(ctx, sha);

    // Must NOT short-circuit — a real deploy runs and restores health.
    expect(ctx.events.some((e) => e.message?.includes('skipping build'))).toBe(false);
    const proj = ctx.db.select().from(projects).where(eq(projects.id, ctx.projectId)).get();
    expect(proj?.status).toBe('active');
  });

  // The proxy step used to be gated on projects.domain, which predates the
  // derived platform address. A project with no CUSTOM domain still answers on
  // <name>.<platform-domain>, and nothing in create-then-deploy applies a
  // config, so the gate meant a brand-new project deployed successfully to an
  // address Caddy had never been told about — a 404 with a green deploy.
  it('applies the Caddy config even when the project has no custom domain', async () => {
    setSetting(ctx.db, 'platform_domain', 'obrazz-ai.ru');
    const before = readFileSync(callLog, 'utf8').length;

    await deploy(ctx, sha);

    const proj = ctx.db.select().from(projects).where(eq(projects.id, ctx.projectId)).get();
    expect(proj?.domain).toBeNull(); // no custom domain — this is the gated case
    expect(readFileSync(callLog, 'utf8').slice(before)).toContain('localhost:2019/load');
  });

  it('failed build leaves the previous release live', async () => {
    await deploy(ctx, sha);
    const goodCurrent = readlinkSync(join(ctx.baseDir, 'current'));

    const badSha = commitFiles(
      {
        'frostdeploy.json': JSON.stringify({
          kind: 'static',
          build: { command: 'echo broken && exit 1', install: 'none' },
        }),
      },
      'broken build',
    );

    const job = (() => {
      const { deploymentId } = enqueueDeploy(ctx.db, {
        projectId: ctx.projectId,
        serverId: 'srv1',
        sha: badSha,
        commitMsg: null,
        triggeredBy: 'manual',
        force: false,
      });
      return { claimed: claimNextJob(ctx.db)!, deploymentId };
    })();

    await expect(
      handleDeployJob(ctx.deps, job.claimed).finally(() => completeJob(ctx.db, job.claimed.id)),
    ).rejects.toThrow();

    // Live release untouched
    expect(readlinkSync(join(ctx.baseDir, 'current'))).toBe(goodCurrent);
    const dep = ctx.db.select().from(deployments).where(eq(deployments.id, job.deploymentId)).get();
    expect(dep?.status).toBe('failed');
  });
});

/**
 * Task П3 follow-up (ROADMAP §4.1): proves the WIRING half of the GitHub App
 * credential path — `deps.getRepoCredentials(repoUrl)` is actually awaited at
 * the fetch step, with the project's own `repoUrl`, and its resolved value
 * reaches `ensureSource`'s `pat` (verified independently, against git.ts's
 * unchanged credential-file mechanic, in `git.test.ts`). Real local-repo
 * clone/fetch, same as every other test in this file — a stub
 * `getRepoCredentials` here stands in for
 * `GithubAppCredentialProvider.resolveRepoCredentials` (already unit-tested
 * on its own in `github-app-credential-provider.test.ts`).
 */
describe('deploy pipeline E2E (repo credentials wiring, task П3 follow-up)', () => {
  // The shared `originRepo` carries whatever frostdeploy.json the LAST commit
  // (from an earlier describe block, e.g. the "failed build" test right above
  // this one) left in place — a commit here must set its own working build
  // config rather than relying on inherited history, same as every other
  // describe block in this file that isn't first.
  const workingBuild = {
    'frostdeploy.json': JSON.stringify({
      kind: 'static',
      build: {
        command: 'mkdir -p dist && echo ok > dist/index.html',
        output: 'dist',
        install: 'none',
      },
    }),
  };

  it('awaits getRepoCredentials(project.repoUrl) once per deploy and completes normally with the resolved token', async () => {
    const sha = commitFiles(
      { ...workingBuild, 'index.src.txt': 'creds-wiring' },
      'repo creds wiring',
    );
    const ctx = setup('static', `creds-app-${Date.now()}`);

    const calls: string[] = [];
    ctx.deps.getRepoCredentials = async (repoUrl: string) => {
      calls.push(repoUrl);
      return 'ghs_stub_installation_token';
    };

    await deploy(ctx, sha);

    // Exactly the project's own repoUrl, exactly once (the fetch step runs
    // once per deploy) — not the placeholder/global PAT path any more.
    expect(calls).toEqual(['https://github.com/test/repo']);

    const dep = ctx.db
      .select()
      .from(deployments)
      .where(eq(deployments.projectId, ctx.projectId))
      .get();
    expect(dep?.status).toBe('success');
  });

  it('a getRepoCredentials that resolves undefined (no App, no PAT) still deploys — same as the old PAT-absent path', async () => {
    const sha = commitFiles({ ...workingBuild, 'index.src.txt': 'no-creds' }, 'no creds available');
    const ctx = setup('static', `creds-none-${Date.now()}`);
    ctx.deps.getRepoCredentials = async () => undefined;

    await deploy(ctx, sha);

    const dep = ctx.db
      .select()
      .from(deployments)
      .where(eq(deployments.projectId, ctx.projectId))
      .get();
    expect(dep?.status).toBe('success');
  });
});

describe('deploy pipeline E2E (node)', () => {
  it('installs a hardened unit with the REAL start command and allocates a port', async () => {
    const sha = commitFiles(
      {
        'server.js': 'console.log("srv")',
        'frostdeploy.json': JSON.stringify({
          kind: 'node',
          build: { command: null, install: 'none' },
          run: { command: 'node server.js', healthcheckPath: '/health' },
        }),
      },
      'node app',
    );
    const name = `node-${Date.now()}`;
    const ctx = setup('node', name);
    await deploy(ctx, sha);

    const unitPath = join(base, 'units', `fd-${name}.service`);
    expect(existsSync(unitPath)).toBe(true);
    const unit = readFileSync(unitPath, 'utf8');
    // The v1 bug: hardcoded `npm start`. V2 must render the real command.
    expect(unit).toContain(`node server.js`);
    expect(unit).not.toContain('npm start');
    expect(unit).toContain('NoNewPrivileges=yes');
    expect(unit).toContain('ProtectSystem=strict');
    expect(unit).toMatch(/WorkingDirectory=.*\/current/);

    const proj = ctx.db.select().from(projects).where(eq(projects.id, ctx.projectId)).get();
    expect(proj?.port).toBe(4300); // first port of the server range

    const calls = readFileSync(callLog, 'utf8');
    // The unit is installed through the root-owned validating helper, which does
    // its own daemon-reload — the panel no longer calls systemctl for that, and
    // the sudoers whitelist no longer grants it (AUDIT C-3).
    expect(calls).toContain(`fd-install-unit fd-${name}`);
    expect(calls).toContain(`systemctl restart fd-${name}`);
    // Health check hit the allocated port on the configured path
    expect(calls).toMatch(new RegExp(`curl .*127\\.0\\.0\\.1:4300/health`));
  });

  it('tears down the unit and frees the port when a node app switches to static (T2.11)', async () => {
    const name = `node2static-${Date.now()}`;
    const ctx = setup('node', name);

    const nodeSha = commitFiles(
      {
        'server.js': 'console.log("srv")',
        'frostdeploy.json': JSON.stringify({
          kind: 'node',
          build: { command: null, install: 'none' },
          run: { command: 'node server.js', healthcheckPath: '/health' },
        }),
      },
      'as node',
    );
    await deploy(ctx, nodeSha);

    const unitPath = join(base, 'units', `fd-${name}.service`);
    expect(existsSync(unitPath)).toBe(true);
    expect(ctx.db.select().from(projects).where(eq(projects.id, ctx.projectId)).get()?.port).toBe(
      4300,
    );

    // The repo flips to a static site.
    const staticSha = commitFiles(
      {
        'index.src.txt': 'now static',
        'frostdeploy.json': JSON.stringify({
          kind: 'static',
          build: {
            command: 'mkdir -p dist && cp index.src.txt dist/index.html',
            output: 'dist',
            install: 'none',
          },
        }),
      },
      'now static',
    );
    await deploy(ctx, staticSha);

    // Stale unit removed, port freed, kind persisted as static.
    expect(existsSync(unitPath)).toBe(false);
    const proj = ctx.db.select().from(projects).where(eq(projects.id, ctx.projectId)).get();
    expect(proj?.port).toBeNull();
    expect(proj?.kind).toBe('static');
    expect(proj?.status).toBe('active');
  });

  // Reproduces the stale-kind routing bug: the project row was created with
  // kind='static' (the UI's pre-create detector guessed static — e.g. a Hono
  // repo with no recognizable framework marker), but the repo's
  // frostdeploy.json resolves the REAL kind to 'node'. The pipeline allocates
  // a port and persists it, but historically only persisted `kind` to the DB
  // AFTER the 'proxy' step — so collectServerSites() read the still-stale
  // kind='static' and rendered a file_server route (pointing at a dist/ that
  // was never built) instead of a reverse_proxy to the live unit. The unit
  // comes up healthy; the public address 404s anyway.
  it('routes to the allocated port, not a file_server, when a DB kind=static project resolves to node (stale-kind bug)', async () => {
    const sha = commitFiles(
      {
        'server.js': 'console.log("srv")',
        'frostdeploy.json': JSON.stringify({
          kind: 'node',
          build: { command: null, install: 'none' },
          run: { command: 'node server.js', healthcheckPath: '/health' },
        }),
      },
      'node app misfiled as static',
    );
    const name = `stale-static-${Date.now()}`;
    // Project row created with kind='static' — the pre-create detector's guess.
    const ctx = setup('static', name);
    setSetting(ctx.db, 'platform_domain', 'obrazz-ai.ru');

    await deploy(ctx, sha);

    const proj = ctx.db.select().from(projects).where(eq(projects.id, ctx.projectId)).get();
    expect(proj?.port).toBe(4300);

    const config = readAppliedCaddyConfig();
    const domain = `${name}.obrazz-ai.ru`;
    const handlers = siteHandlers(config, domain);
    expect(handlers.some((h) => h.handler === 'file_server')).toBe(false);
    const proxy = handlers.find((h) => h.handler === 'reverse_proxy') as
      { upstreams: Array<{ dial: string }> } | undefined;
    expect(proxy).toBeTruthy();
    expect(proxy!.upstreams[0]!.dial).toBe('127.0.0.1:4300');
  });

  // Mirror case: a project switching node → static. The reconcile branch frees
  // the port in the DB (port: null) but historically didn't persist kind until
  // AFTER the 'proxy' step, so collectServerSites() still saw kind='node' with
  // port=null — renderCaddyConfig() throws "node site ... has no port",
  // failing an otherwise-successful deploy outright (this only manifests once
  // the project actually has an address to route, i.e. platform_domain set).
  it('deploys without throwing and serves file_server when a node project resolves to static (mirror of stale-kind bug)', async () => {
    const name = `stale-node-${Date.now()}`;
    const ctx = setup('node', name);
    setSetting(ctx.db, 'platform_domain', 'obrazz-ai.ru');

    const nodeSha = commitFiles(
      {
        'server.js': 'console.log("srv")',
        'frostdeploy.json': JSON.stringify({
          kind: 'node',
          build: { command: null, install: 'none' },
          run: { command: 'node server.js', healthcheckPath: '/health' },
        }),
      },
      'as node (mirror)',
    );
    await deploy(ctx, nodeSha);

    const staticSha = commitFiles(
      {
        'index.src.txt': 'now static (mirror)',
        'frostdeploy.json': JSON.stringify({
          kind: 'static',
          build: {
            command: 'mkdir -p dist && cp index.src.txt dist/index.html',
            output: 'dist',
            install: 'none',
          },
        }),
      },
      'now static (mirror)',
    );

    await deploy(ctx, staticSha);

    const proj = ctx.db.select().from(projects).where(eq(projects.id, ctx.projectId)).get();
    expect(proj?.status).toBe('active');
    expect(proj?.kind).toBe('static');

    const config = readAppliedCaddyConfig();
    const domain = `${name}.obrazz-ai.ru`;
    const handlers = siteHandlers(config, domain);
    expect(handlers.some((h) => h.handler === 'file_server')).toBe(true);
    expect(handlers.some((h) => h.handler === 'reverse_proxy')).toBe(false);
  });

  // Третья грань того же «шаг proxy читает БД, а не resolved»: не kind/port, а
  // ПУТЬ докрута. `staticRootFor` (server/src/services/caddy-service.ts) строит
  // его из колонок `services.root_dir`/`services.output_dir`, а не из
  // `resolved.*`. Расхождение файла и БД здесь возможно всегда: строку сервиса
  // заводит мастер по догадке детектора (`dist`), а авторитетен
  // `frostdeploy.json` (`build.output`), и увидеть промах нечем — деплой
  // зелёный, юнита нет, Caddy молча раздаёт несуществующий каталог (404 на
  // рабочем сайте). Замок стоит на том, что колонки едут в БД ДО шага proxy —
  // сегодня это делает `ensureServiceRow` в начале обеих веток.
  it('serves the outputDir from frostdeploy.json, not the one the DB row was created with', async () => {
    const name = `stale-output-${Date.now()}`;
    // Строка проекта создана с outputDir='dist' (дефолт схемы — догадка
    // детектора), файл же собирает в build/.
    const ctx = setup('static', name);
    setSetting(ctx.db, 'platform_domain', 'obrazz-ai.ru');

    const sha = commitFiles(
      {
        'index.src.txt': 'served from build/',
        'frostdeploy.json': JSON.stringify({
          kind: 'static',
          build: {
            command: 'mkdir -p build && cp index.src.txt build/index.html',
            output: 'build',
            install: 'none',
          },
        }),
      },
      'static site building into build/',
    );

    await deploy(ctx, sha);

    // Колонка строки сервиса — слепок файла, и она обязана быть свежей уже к
    // шагу proxy, а не «к следующему деплою».
    const row = ctx.db.select().from(services).where(eq(services.projectId, ctx.projectId)).get();
    expect(row?.outputDir).toBe('build');

    const config = readAppliedCaddyConfig();
    const handlers = siteHandlers(config, `${name}.obrazz-ai.ru`);
    const fileServer = handlers.find((h) => h.handler === 'file_server') as
      { root: string } | undefined;
    expect(fileServer).toBeTruthy();
    expect(fileServer!.root).toBe(join(ctx.baseDir, 'current', 'build'));
    expect(readFileSync(join(fileServer!.root, 'index.html'), 'utf8')).toBe('served from build/');
  });

  // §8.7 — та же дыра, что у мультисервиса, но на ОДИНОЧНОМ проекте с
  // `rootDir`: симлинк `data` вешался в корень релиза, а `WorkingDirectory`
  // юнита — `current/<rootDir>`. Приложение, пишущее в относительный `data/`,
  // попадало ВНУТРЬ каталога релиза, и следующий деплой уносил записи молча.
  // Ровно случай FNO (`rootDir: "website"`, заявки в `data/leads.jsonl`).
  it('links shared/data into the service dir, not just the release root, when rootDir is set (§8.7)', async () => {
    const name = `rootdir-data-${Date.now()}`;
    const ctx = setup('node', name);
    const mk = (msg: string) =>
      commitFiles(
        {
          'website/server.js': `console.log("${msg}")`,
          'frostdeploy.json': JSON.stringify({
            kind: 'node',
            rootDir: 'website',
            build: { command: null, install: 'none' },
            run: { command: 'node server.js', healthcheckPath: '/health' },
          }),
        },
        msg,
      );

    await deploy(ctx, mk('rootdir v1'));

    const link = join(ctx.baseDir, 'current', 'website', 'data');
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(realpathSync(link)).toBe(realpathSync(join(ctx.baseDir, 'shared', 'data')));
    // Корень релиза свою ссылку сохраняет (инвариант 7 — legacy не меняется).
    expect(lstatSync(join(ctx.baseDir, 'current', 'data')).isSymbolicLink()).toBe(true);

    // Абсолютный путь для тех, кому мало относительного `data/`.
    expect(readFileSync(join(ctx.baseDir, 'shared', '.env'), 'utf8')).toContain(
      `FD_SHARED_DIR="${join(ctx.baseDir, 'shared')}"`,
    );

    writeFileSync(join(link, 'leads.jsonl'), '{"lead":1}\n');
    await deploy(ctx, mk('rootdir v2'));

    expect(
      readFileSync(join(ctx.baseDir, 'current', 'website', 'data', 'leads.jsonl'), 'utf8'),
    ).toBe('{"lead":1}\n');
  });

  it('rolls back to the previous release when systemctl restart fails (T1.3)', async () => {
    const name = `node-rb-${Date.now()}`;
    const mk = (msg: string) =>
      commitFiles(
        {
          'server.js': `console.log("${msg}")`,
          'frostdeploy.json': JSON.stringify({
            kind: 'node',
            build: { command: null, install: 'none' },
            run: { command: 'node server.js', healthcheckPath: '/health' },
          }),
        },
        msg,
      );

    const ctx = setup('node', name);
    const shaGood = mk('good');
    await deploy(ctx, shaGood);
    const goodCurrent = readlinkSync(join(ctx.baseDir, 'current'));

    // Next deploy: restart of THIS service fails hard.
    const shaBad = mk('bad');
    process.env.FD_STUB_FAIL_RESTART = `fd-${name}`;
    try {
      await expect(deploy(ctx, shaBad)).rejects.toThrow(/failed to restart|restart/i);
    } finally {
      delete process.env.FD_STUB_FAIL_RESTART;
    }

    // current must be rolled back to the good release, and the deploy is failed
    expect(readlinkSync(join(ctx.baseDir, 'current'))).toBe(goodCurrent);
    const proj = ctx.db.select().from(projects).where(eq(projects.id, ctx.projectId)).get();
    expect(proj?.status).toBe('error');
  });
});

/**
 * `assets`: an SSR project's own static output, served off disk by Caddy with a
 * real Cache-Control instead of through Node with max-age=0.
 *
 * The permission half is why this needs an E2E test at all: the generated route
 * can be perfect and still answer 403, because the deploy tree inherits the
 * panel's UMask=0027 and `grantWebServerAccess` had only ever been called for
 * static services.
 */
describe('deploy pipeline E2E (node assets)', () => {
  const buildsAssets = (assets: Record<string, unknown> | undefined) =>
    commitFiles(
      {
        'server.js': 'console.log("srv")',
        'asset.src.css': 'body{color:red}',
        'frostdeploy.json': JSON.stringify({
          kind: 'node',
          build: {
            // Shaped like a real SSR build output: public client bundle next to
            // server-side code. `dist/server/entry.mjs` is written 0600 on
            // purpose — the scoping test below leans on it, and its mode must
            // not depend on the ambient umask of whoever runs the suite.
            command:
              'mkdir -p dist/client/_astro dist/server && cp asset.src.css dist/client/_astro/app.css && ' +
              'echo "export{}" > dist/server/entry.mjs && chmod 600 dist/server/entry.mjs && echo BUILT',
            install: 'none',
          },
          run: { command: 'node server.js', healthcheckPath: '/health' },
          ...(assets ? { assets } : {}),
        }),
      },
      'ssr with assets',
    );

  it('serves the declared paths off disk, cached, ahead of the proxy', async () => {
    const name = `assets-${Date.now()}`;
    const ctx = setup('node', name);
    setSetting(ctx.db, 'platform_domain', 'obrazz-ai.ru');

    await deploy(ctx, buildsAssets({ root: 'dist/client', paths: ['/_astro/*'] }));

    const subroutes = siteSubroutes(readAppliedCaddyConfig(), `${name}.obrazz-ai.ru`);
    expect(subroutes.map((s) => s.handle.map((h) => h.handler))).toEqual([
      ['headers', 'request_body', 'encode'],
      ['headers', 'file_server'],
      ['reverse_proxy'],
    ]);

    const [cache, fileServer] = subroutes[1]!.handle as unknown as [
      { response: { set: Record<string, string[]> } },
      { root: string; pass_thru?: boolean },
    ];
    // Матч по пути И по наличию файла: промах не совпадает с этим маршрутом и
    // уходит приложению без нашего `immutable` (DOM-F2).
    expect(subroutes[1]!.match).toEqual([
      {
        path: ['/_astro/*'],
        file: {
          root: join(ctx.baseDir, 'current', 'dist/client'),
          try_files: ['{http.request.uri.path}'],
        },
      },
    ]);
    expect(cache.response.set['Cache-Control']).toEqual(['public, max-age=31536000, immutable']);
    // Through `current`, not the release — that symlink is what lets the next
    // activation change what is served with no Caddy reload.
    expect(fileServer.root).toBe(join(ctx.baseDir, 'current', 'dist/client'));
    expect(fileServer.pass_thru).toBeUndefined();

    // The row carries the resolved block, defaults filled in — Caddy is
    // rendered from this, not from the repo.
    const svc = ctx.db.select().from(services).where(eq(services.projectId, ctx.projectId)).get();
    expect(JSON.parse(svc!.staticAssets!)).toEqual({
      root: 'dist/client',
      paths: ['/_astro/*'],
      cacheControl: 'public, max-age=31536000, immutable',
      fallback: 'proxy',
    });
  });

  // The 403 half. Caddy runs under its own account, so `other` needs r on the
  // files and x all the way down to them.
  it('makes the asset docroot readable by the web server account', async () => {
    const name = `assets-perm-${Date.now()}`;
    const ctx = setup('node', name);

    await deploy(ctx, buildsAssets({ root: 'dist/client', paths: ['/_astro/*'] }));

    const docroot = join(ctx.baseDir, 'current', 'dist/client');
    expect(statSync(docroot).mode & 0o005).toBe(0o005); // o+rx on the docroot
    expect(statSync(join(docroot, '_astro/app.css')).mode & 0o004).toBe(0o004); // o+r on a file
    expect(statSync(ctx.baseDir).mode & 0o001).toBe(0o001); // o+x to traverse in
  });

  // Not opened wider than declared: an SSR `dist/` also holds server code, and
  // `chmod -R o+rX` on the release would hand it to every local account on the
  // host. `dist/server/entry.mjs` is built 0600, so any recursive widening of
  // the release shows up here.
  it('does not open the rest of the release to the world', async () => {
    const name = `assets-scope-${Date.now()}`;
    const ctx = setup('node', name);

    await deploy(ctx, buildsAssets({ root: 'dist/client', paths: ['/_astro/*'] }));

    expect(statSync(join(ctx.baseDir, 'current', 'dist/server/entry.mjs')).mode & 0o007).toBe(0);
  });

  it('fails before activation when the declared root is not in the build output', async () => {
    const name = `assets-missing-${Date.now()}`;
    const ctx = setup('node', name);

    await expect(
      deploy(ctx, buildsAssets({ root: 'dist/nope', paths: ['/_astro/*'] })),
    ).rejects.toThrow(/assets.root dist\/nope\/ is missing or empty/);
    // Never activated: no live release at all on a first deploy.
    expect(existsSync(join(ctx.baseDir, 'current'))).toBe(false);
  });

  it('rejects an assets.root symlink instead of chmod-ing its target', async () => {
    const name = `assets-symlink-${Date.now()}`;
    const ctx = setup('node', name);
    const victim = join(base, `${name}-victim`);
    mkdirSync(victim, { recursive: true, mode: 0o700 });
    const secret = join(victim, 'secret.env');
    writeFileSync(secret, 'SECRET=value\n', { mode: 0o600 });

    const sha = commitFiles(
      {
        'server.js': 'console.log("srv")',
        'frostdeploy.json': JSON.stringify({
          kind: 'node',
          build: { command: `ln -s ${JSON.stringify(victim)} public`, install: 'none' },
          run: { command: 'node server.js' },
          assets: { root: 'public', paths: ['/*'] },
        }),
      },
      'malicious symlink assets root',
    );

    await expect(deploy(ctx, sha)).rejects.toThrow();
    expect(statSync(victim).mode & 0o777).toBe(0o700);
    expect(statSync(secret).mode & 0o777).toBe(0o600);
    expect(existsSync(join(ctx.baseDir, 'current'))).toBe(false);
  });

  // Dropping the block from frostdeploy.json must actually take the route away
  // — the file is authoritative, the row is a mirror of it.
  it('removes the route when a later deploy drops the block', async () => {
    const name = `assets-drop-${Date.now()}`;
    const ctx = setup('node', name);
    setSetting(ctx.db, 'platform_domain', 'obrazz-ai.ru');

    await deploy(ctx, buildsAssets({ root: 'dist/client', paths: ['/_astro/*'] }));
    expect(siteSubroutes(readAppliedCaddyConfig(), `${name}.obrazz-ai.ru`)).toHaveLength(3);

    await deploy(ctx, buildsAssets(undefined));

    const subroutes = siteSubroutes(readAppliedCaddyConfig(), `${name}.obrazz-ai.ru`);
    expect(subroutes).toHaveLength(1);
    const svc = ctx.db.select().from(services).where(eq(services.projectId, ctx.projectId)).get();
    expect(svc!.staticAssets).toBeNull();
  });
});

// AUDIT (Task 1.4 fix): a worker deploy used to persist kind='node', port=null
// and succeed through install/restart/healthcheck, only to have the ALWAYS-RUN
// 'proxy' step blow up: collectServerSites() built a node-kind CaddySite for
// the project's platform address with port=null, and renderCaddyConfig()
// throws "node site <domain> has no port" — failing an otherwise-successful
// deploy. This only manifests once the project has an address to route (i.e.
// platform_domain configured), which is why the other node e2e tests above
// (no platform_domain set) never caught it.
describe('deploy pipeline E2E (worker)', () => {
  it('completes with no port allocated and passes the proxy step under a platform domain', async () => {
    const name = `worker-${Date.now()}`;
    const ctx = setup('node', name);
    setSetting(ctx.db, 'platform_domain', 'obrazz-ai.ru');

    const sha = commitFiles(
      {
        'bot.js': 'console.log("bot")',
        'frostdeploy.json': JSON.stringify({
          build: { command: null, install: 'none' },
          run: { command: 'node bot.js' },
          runtime: 'node',
          role: 'worker',
        }),
      },
      'worker bot',
    );

    const savedSettle = process.env.FD_WORKER_SETTLE_MS;
    process.env.FD_WORKER_SETTLE_MS = '0'; // no 4s wait in the test
    try {
      await deploy(ctx, sha);
    } finally {
      if (savedSettle === undefined) delete process.env.FD_WORKER_SETTLE_MS;
      else process.env.FD_WORKER_SETTLE_MS = savedSettle;
    }

    const proj = ctx.db.select().from(projects).where(eq(projects.id, ctx.projectId)).get();
    expect(proj?.status).toBe('active');
    expect(proj?.port).toBeNull();

    const unitPath = join(base, 'units', `fd-${name}.service`);
    expect(existsSync(unitPath)).toBe(true);
    expect(readFileSync(unitPath, 'utf8')).not.toContain('Environment=PORT=');

    // The proxy step (which always runs) must not throw, and the worker must
    // get no route at all — neither the platform address nor anything else.
    const config = readAppliedCaddyConfig();
    const domain = `${name}.obrazz-ai.ru`;
    expect(siteHandlers(config, domain)).toEqual([]);
  });

  // Finding I2 (final whole-branch review): an already-deployed web project
  // (port allocated, has a live reverse_proxy route) redeploys with
  // frostdeploy.json now resolving to role='worker'. Nothing nulled the
  // stale port, so it (a) got baked into the worker's unit as
  // Environment=PORT=<stale>, (b) collectServerSites only skips port===null
  // so the platform address kept reverse_proxy-ing to a dead port (502), and
  // (c) the port row stayed reserved forever.
  it('releases the stale port when a web project redeploys as a worker (I2)', async () => {
    const name = `web2worker-${Date.now()}`;
    const ctx = setup('node', name);
    setSetting(ctx.db, 'platform_domain', 'obrazz-ai.ru');

    const webSha = commitFiles(
      {
        'server.js': 'console.log("srv")',
        'frostdeploy.json': JSON.stringify({
          kind: 'node',
          build: { command: null, install: 'none' },
          run: { command: 'node server.js', healthcheckPath: '/health' },
        }),
      },
      'as web',
    );
    await deploy(ctx, webSha);

    const afterWeb = ctx.db.select().from(projects).where(eq(projects.id, ctx.projectId)).get();
    expect(afterWeb?.port).toBe(4300);

    const workerSha = commitFiles(
      {
        'bot.js': 'console.log("bot")',
        'frostdeploy.json': JSON.stringify({
          build: { command: null, install: 'none' },
          run: { command: 'node bot.js' },
          runtime: 'node',
          role: 'worker',
        }),
      },
      'now a worker',
    );

    const savedSettle = process.env.FD_WORKER_SETTLE_MS;
    process.env.FD_WORKER_SETTLE_MS = '0';
    try {
      await deploy(ctx, workerSha);
    } finally {
      if (savedSettle === undefined) delete process.env.FD_WORKER_SETTLE_MS;
      else process.env.FD_WORKER_SETTLE_MS = savedSettle;
    }

    const proj = ctx.db.select().from(projects).where(eq(projects.id, ctx.projectId)).get();
    expect(proj?.status).toBe('active');
    expect(proj?.port).toBeNull();

    const unitPath = join(base, 'units', `fd-${name}.service`);
    expect(existsSync(unitPath)).toBe(true);
    expect(readFileSync(unitPath, 'utf8')).not.toContain('Environment=PORT=');

    const config = readAppliedCaddyConfig();
    const domain = `${name}.obrazz-ai.ru`;
    expect(siteHandlers(config, domain)).toEqual([]);
  });
});

/**
 * §3.38(а). Живой отказ 30.08.2026: консоль деплоя показала ОДНУ строку —
 * «Health check failed …» — а причина (`Error: ENOENT … mkdir`) лежала в
 * `journalctl -u fd-<проект>` на чужом сервере. Владелец панели туда не ходит:
 * это и есть штатный сценарий продукта. Здесь проверяется не только то, что
 * хвост журнала доехал, но и КОГДА он прочитан — до отката: откат
 * перезапускает юниты прошлого релиза, и после него в журнале уже вывод
 * восстановленного процесса, а не того, который не поднялся.
 */
describe('deploy pipeline E2E (хвост журнала при провале health-check, §3.38а)', () => {
  it('кладёт хвост journalctl в лог деплоя — и делает это ДО отката', async () => {
    const name = `journal-${Date.now()}`;
    const ctx = setup('node', name);

    const sha = commitFiles(
      {
        'bot.js': 'console.log("bot")',
        'frostdeploy.json': JSON.stringify({
          build: { command: null, install: 'none' },
          run: { command: 'node bot.js' },
          runtime: 'node',
          role: 'worker',
        }),
      },
      'worker that will die',
    );

    const savedSettle = process.env.FD_WORKER_SETTLE_MS;
    process.env.FD_WORKER_SETTLE_MS = '0';
    try {
      // Первый деплой здоровый — он и создаёт прошлый релиз, на который потом
      // откатываться (без него rollback — no-op, и порядок нечем проверить).
      await deploy(ctx, sha);

      const nextSha = commitFiles({ 'bot.js': 'console.log("bot 2")' }, 'worker rev 2');
      process.env.FD_STUB_DEAD_WORKER = '1';
      const deploymentId = enqueueDeploy(ctx.db, {
        projectId: ctx.projectId,
        serverId: 'srv1',
        sha: nextSha,
        commitMsg: null,
        triggeredBy: 'manual',
        force: false,
      }).deploymentId;
      const job = claimNextJob(ctx.db)!;
      await expect(handleDeployJob(ctx.deps, job)).rejects.toThrow(/health check failed/i);
      completeJob(ctx.db, job.id, 'failed');

      const log = deployLog(ctx, deploymentId);
      expect(log).toContain(journalTailHeader(`fd-${name}`, JOURNAL_TAIL_LINES));
      expect(log).toContain('Error: ENOENT mkdir website/data/drafts');
      expect(log).toContain(journalTailFooter(`fd-${name}`));

      // Порядок: журнал прочитан РАНЬШЕ, чем откат тронул юниты.
      expect(log.indexOf(journalTailHeader(`fd-${name}`, JOURNAL_TAIL_LINES))).toBeLessThan(
        log.indexOf('Rolling back to previous release'),
      );
    } finally {
      delete process.env.FD_STUB_DEAD_WORKER;
      if (savedSettle === undefined) delete process.env.FD_WORKER_SETTLE_MS;
      else process.env.FD_WORKER_SETTLE_MS = savedSettle;
    }
  });
});

// Task 1.5: the python runtime branch. Uses a REAL `python3 -m venv` +
// `pip install` (python3 is present on this dev machine) rather than mocking
// the install step, the same "no untested layer below the mocks" standard as
// the rest of this file. requirements.txt is empty so the install is fast and
// makes no network call (the venv's bundled pip is already latest).
//
// Slowest single test in the suite even so — creating a venv is disk-bound and
// the file-wide 30s floor is not enough for it under full-suite parallel load,
// hence the explicit 90s (same ceiling as the other heavyweights here).
/**
 * Пути, которые панель забрала себе через root-хелпер: строки
 * `fd-create-user --build-reclaim <user> <path>` из журнала вызовов стабов.
 */
function reclaimedPaths(log: string): string[] {
  return log
    .split('\n')
    .filter((l) => l.startsWith('fd-create-user --build-reclaim '))
    .map((l) => l.split(' ')[3]!);
}

/**
 * Зависимость едет вендоренным тарболлом: тест обязан работать без сети, а
 * пустой `npm ci` каталога node_modules не создаёт вовсе — кэшировать было бы
 * нечего, и тест бы ничего не проверял.
 */
function vendorTarball(): void {
  const pkgDir = join(originRepo, '.vendor-src', 'package');
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), '{"name":"ld","version":"1.0.0"}');
  writeFileSync(join(pkgDir, 'index.js'), 'module.exports = 1;\n');
  execFileSync('tar', [
    '-czf',
    join(originRepo, 'ld-1.0.0.tgz'),
    '-C',
    join(pkgDir, '..'),
    'package',
  ]);
  rmSync(join(originRepo, '.vendor-src'), { recursive: true, force: true });
}

describe('deploy pipeline E2E (dependency cache)', () => {
  it('ставит node_modules один раз и переиспользует их следующим деплоем', async () => {
    vendorTarball();
    const lock = {
      name: 'depcache',
      version: '1.0.0',
      lockfileVersion: 3,
      requires: true,
      packages: {
        '': { name: 'depcache', version: '1.0.0', dependencies: { ld: 'file:ld-1.0.0.tgz' } },
        'node_modules/ld': { version: '1.0.0', resolved: 'file:ld-1.0.0.tgz' },
      },
    };
    const sha = commitFiles(
      {
        'package.json': JSON.stringify({
          name: 'depcache',
          version: '1.0.0',
          private: true,
          dependencies: { ld: 'file:ld-1.0.0.tgz' },
        }),
        'package-lock.json': JSON.stringify(lock),
        'index.src.txt': 'hi',
        'frostdeploy.json': JSON.stringify({
          kind: 'static',
          build: {
            // Сборка обязана видеть зависимости через симлинк node_modules —
            // иначе кэш «работает», а сайт собирается пустым.
            command:
              'test -f node_modules/ld/index.js && mkdir -p dist && cp index.src.txt dist/index.html',
            output: 'dist',
            install: 'auto',
          },
        }),
      },
      'repo with a vendored dependency',
    );
    const ctx = setup('static', `depcache-${Date.now()}`);

    const first = await deploy(ctx, sha);
    const second = await deploy(ctx, sha, true);

    const logOf = (id: string) =>
      ctx.db
        .select()
        .from(deploymentLogs)
        .where(eq(deploymentLogs.deploymentId, id))
        .all()
        .map((r) => r.chunk)
        .join('\n');

    expect(logOf(first)).toContain('Dependencies: cached for reuse');
    expect(logOf(second)).toContain('Dependencies: reused from cache');
    // Вторая установка не выполнялась — npm об этом не отчитывался.
    expect(logOf(second)).not.toContain('added 1 package');

    const current = readlinkSync(join(ctx.baseDir, 'current'));
    expect(lstatSync(join(current, 'node_modules')).isSymbolicLink()).toBe(true);
    expect(existsSync(join(current, 'node_modules', 'ld', 'index.js'))).toBe(true);
    // Сайт собран — сборка ходила по симлинку и нашла зависимость.
    expect(readFileSync(join(current, 'dist', 'index.html'), 'utf8')).toBe('hi');

    // Слот пережил релиз: он лежит в shared/, а не в каталоге релиза.
    const slot = readlinkSync(join(current, 'node_modules'));
    expect(slot).toContain(join('shared', '.cache', 'deps', 'app'));

    // Владение слотом здесь НЕ проверяется: этот блок гоняется без
    // FD_BUILD_HELPER, то есть без изоляции сборки, и слотом владеет сама
    // панель. Возврат слота сборщиком — блок «dependency cache × build
    // isolation» ниже.
  }, 120_000);

  // Локальные пакеты (workspaces, `link:`) держат в node_modules относительные
  // симлинки НАРУЖУ каталога — после переезда в общий слот они указывают в
  // никуда. Для таких проектов кэш обязан выключаться сам.
  it('не кэширует зависимости проекта со ссылками на локальные пакеты', async () => {
    const sha = commitFiles(
      {
        'local/package.json': '{"name":"local","version":"1.0.0"}',
        'package.json': JSON.stringify({
          name: 'linked',
          version: '1.0.0',
          private: true,
          dependencies: { local: 'file:local' },
        }),
        'package-lock.json': JSON.stringify({
          name: 'linked',
          version: '1.0.0',
          lockfileVersion: 3,
          requires: true,
          packages: {
            '': { name: 'linked', version: '1.0.0', dependencies: { local: 'file:local' } },
            local: { name: 'local', version: '1.0.0' },
            'node_modules/local': { resolved: 'local', link: true },
          },
        }),
        'index.src.txt': 'hi',
        'frostdeploy.json': JSON.stringify({
          kind: 'static',
          build: {
            command: 'mkdir -p dist && cp index.src.txt dist/index.html',
            output: 'dist',
            install: 'auto',
          },
        }),
      },
      'repo with a linked local package',
    );
    const ctx = setup('static', `linked-${Date.now()}`);

    const deploymentId = await deploy(ctx, sha);

    const log = ctx.db
      .select()
      .from(deploymentLogs)
      .where(eq(deploymentLogs.deploymentId, deploymentId))
      .all()
      .map((r) => r.chunk)
      .join('\n');
    expect(log).toContain('Package manager: npm');
    expect(log).not.toContain('Dependencies: cached for reuse');

    const current = readlinkSync(join(ctx.baseDir, 'current'));
    // node_modules остались в релизе — обычным каталогом, как и до кэша.
    expect(lstatSync(join(current, 'node_modules')).isSymbolicLink()).toBe(false);
  }, 120_000);
});

/**
 * Тот самый инцидент 13.08.2026. Кэш зависимостей вынес node_modules в
 * shared/.cache/deps/<service>/<key> и подставил в релиз симлинк — но слот
 * остался 0750 fd-<project>, во владении СБОРЩИКА, а юнит сайта работает от
 * другого пользователя (у проекта без unixUser — от frostdeploy). Node не смог
 * прочитать зависимости по симлинку, и живой сайт лёг с `Cannot find package`.
 *
 * Каталог релиза этой беды не знал, потому что его панель забирает себе
 * `--build-reclaim`. Здесь проверяется, что через тот же возврат проходит и
 * слот. Блок отдельный, потому что беда существует ТОЛЬКО под изоляцией
 * сборки (FD_BUILD_HELPER): без неё слотом и так владеет панель.
 */
describe('deploy pipeline E2E (dependency cache × build isolation)', () => {
  let savedBuildHelper: string | undefined;
  beforeEach(() => {
    savedBuildHelper = process.env.FD_BUILD_HELPER;
    process.env.FD_BUILD_HELPER = join(stubDir, 'fd-run-build');
    writeFileSync(callLog, '');
  });
  afterEach(() => {
    if (savedBuildHelper === undefined) delete process.env.FD_BUILD_HELPER;
    else process.env.FD_BUILD_HELPER = savedBuildHelper;
  });

  it('возвращает слот панели и на промахе, и на попадании в кэш', async () => {
    vendorTarball();
    const sha = commitFiles(
      {
        'package.json': JSON.stringify({
          name: 'depown',
          version: '1.0.0',
          private: true,
          dependencies: { ld: 'file:ld-1.0.0.tgz' },
        }),
        'package-lock.json': JSON.stringify({
          name: 'depown',
          version: '1.0.0',
          lockfileVersion: 3,
          requires: true,
          packages: {
            '': { name: 'depown', version: '1.0.0', dependencies: { ld: 'file:ld-1.0.0.tgz' } },
            'node_modules/ld': { version: '1.0.0', resolved: 'file:ld-1.0.0.tgz' },
          },
        }),
        'index.src.txt': 'hi',
        'frostdeploy.json': JSON.stringify({
          kind: 'static',
          build: {
            command: 'mkdir -p dist && cp index.src.txt dist/index.html',
            output: 'dist',
            install: 'auto',
          },
        }),
      },
      'repo for the dependency-slot ownership regression',
    );
    const ctx = setup('static', `depown-${Date.now()}`);

    await deploy(ctx, sha);
    const afterMiss = readFileSync(callLog, 'utf8');
    writeFileSync(callLog, '');
    await deploy(ctx, sha, true);
    const afterHit = readFileSync(callLog, 'utf8');

    // Каталог слота — родитель того node_modules, на который смотрит релиз.
    const link = readlinkSync(join(ctx.baseDir, 'current', 'node_modules'));
    const slotDir = link.slice(0, link.lastIndexOf('/'));

    // Промах: слот наполнил сборщик — возврат обязателен.
    expect(reclaimedPaths(afterMiss)).toContain(slotDir);
    // Попадание: установки не было, но слот всё равно проводится через возврат —
    // его мог оставить сборщик предыдущего деплоя.
    expect(reclaimedPaths(afterHit)).toContain(slotDir);
  }, 120_000);

  // Отказ на шаге install — тоже возврат. Питонный слот наполняется на месте
  // (venv нельзя переносить: в bin/* зашиты абсолютные пути), поэтому упавший
  // `pip install` оставляет каталог слота уже созданным сборщиком. Без возврата
  // он остался бы чужим навсегда, и панель не смогла бы его даже убрать.
  it('возвращает слот панели, когда деплой упал на шаге install', async () => {
    const name = `pyfail-${Date.now()}`;
    const ctx = setup('node', name);
    const sha = commitFiles(
      {
        // Пакета нет ни в кэше, ни в сети — pip падает внутри шага install.
        'requirements.txt': 'fd-no-such-package-ever==0.0.1\n',
        'bot.py': 'print("never")\n',
        'frostdeploy.json': JSON.stringify({
          runtime: 'python',
          role: 'worker',
          build: { command: null, install: 'auto' },
          run: { command: '.venv/bin/python bot.py' },
        }),
      },
      'python worker whose pip install cannot succeed',
    );

    await expect(deploy(ctx, sha)).rejects.toThrow();

    const depsRoot = join(ctx.baseDir, 'shared', '.cache', 'deps', 'app');
    const keys = readdirSync(depsRoot);
    expect(keys).toHaveLength(1);
    expect(reclaimedPaths(readFileSync(callLog, 'utf8'))).toContain(join(depsRoot, keys[0]!));
  }, 120_000);

  // Отказ сборки не отменяет возврата слота: зависимости уже уехали в shared/
  // и остались бы во владении сборщика — следующий, успешный деплой попал бы в
  // такой слот и отдал сайту нечитаемый node_modules.
  it('возвращает слот панели даже если сборка упала', async () => {
    vendorTarball();
    const sha = commitFiles(
      {
        'package.json': JSON.stringify({
          name: 'depcachefail',
          version: '1.0.0',
          private: true,
          dependencies: { ld: 'file:ld-1.0.0.tgz' },
        }),
        'package-lock.json': JSON.stringify({
          name: 'depcachefail',
          version: '1.0.0',
          lockfileVersion: 3,
          requires: true,
          packages: {
            '': {
              name: 'depcachefail',
              version: '1.0.0',
              dependencies: { ld: 'file:ld-1.0.0.tgz' },
            },
            'node_modules/ld': { version: '1.0.0', resolved: 'file:ld-1.0.0.tgz' },
          },
        }),
        'frostdeploy.json': JSON.stringify({
          kind: 'static',
          build: { command: 'exit 7', output: 'dist', install: 'auto' },
        }),
      },
      'repo whose build fails after a successful install',
    );
    const ctx = setup('static', `depcachefail-${Date.now()}`);

    writeFileSync(callLog, '');
    await expect(deploy(ctx, sha)).rejects.toThrow();

    const depsRoot = join(ctx.baseDir, 'shared', '.cache', 'deps', 'app');
    const keys = readdirSync(depsRoot);
    expect(keys).toHaveLength(1);
    expect(reclaimedPaths(readFileSync(callLog, 'utf8'))).toContain(join(depsRoot, keys[0]!));
  }, 120_000);

  /**
   * Апгрейд с БАГОВАННОЙ версии — единственная конфигурация, которая реально
   * упала, и до этого теста её не проверял никто. На таком сервере корень
   * слотов уже существует и создан СБОРЩИКОМ: `fd-<project>:fd-<project> 0750`,
   * панель в него не входит. Дальше всё ломается бесшумно: `test -f
   * <key>/.fd-complete` даёт EACCES (то есть «промах», а не «не знаю»), сборщик
   * пересоздаёт слот у себя, finishDepSlot не видит даже каталога и молча
   * выходит — и релиз активируется с нечитаемыми зависимостями.
   *
   * Недоступность моделируется тем же приёмом, что и FD_STUB_LOCK_ON_OWN:
   * тесты идут одним uid, поэтому «чужой каталог» — это `chmod 0000`.
   */
  it('чинит кэш, оставшийся во владении сборщика от прежней версии', async () => {
    vendorTarball();
    const sha = commitFiles(
      {
        'package.json': JSON.stringify({
          name: 'depmig',
          version: '1.0.0',
          private: true,
          dependencies: { ld: 'file:ld-1.0.0.tgz' },
        }),
        'package-lock.json': JSON.stringify({
          name: 'depmig',
          version: '1.0.0',
          lockfileVersion: 3,
          requires: true,
          packages: {
            '': { name: 'depmig', version: '1.0.0', dependencies: { ld: 'file:ld-1.0.0.tgz' } },
            'node_modules/ld': { version: '1.0.0', resolved: 'file:ld-1.0.0.tgz' },
          },
        }),
        'index.src.txt': 'hi',
        'frostdeploy.json': JSON.stringify({
          kind: 'static',
          build: {
            command:
              'test -f node_modules/ld/index.js && mkdir -p dist && cp index.src.txt dist/index.html',
            output: 'dist',
            install: 'auto',
          },
        }),
      },
      'repo for the dependency-cache migration regression',
    );
    const ctx = setup('static', `depmig-${Date.now()}`);
    const sharedCache = join(ctx.baseDir, 'shared', '.cache');

    // Первый деплой — просто чтобы кэш существовал, как на живом сервере.
    await deploy(ctx, sha);

    // …а теперь он выглядит так, как его оставила багованная версия: корень
    // слотов создан сборщиком и панели недоступен.
    const depsDir = join(sharedCache, 'deps');
    chmodSync(depsDir, 0o000);
    writeFileSync(callLog, '');

    const second = await deploy(ctx, sha, true);

    // Миграция случилась — и именно по всему shared/.cache, а не по deps:
    // владельца `--build-reclaim` выводит из РОДИТЕЛЯ, а родитель deps — это
    // сам сборщик.
    expect(reclaimedPaths(readFileSync(callLog, 'utf8'))).toContain(sharedCache);
    expect(deployLog(ctx, second)).toContain('one-time migration');
    // Деплой прошёл, кэш снова работает, сборка видела зависимости.
    const current = readlinkSync(join(ctx.baseDir, 'current'));
    expect(lstatSync(join(current, 'node_modules')).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(current, 'dist', 'index.html'), 'utf8')).toBe('hi');

    // Одноразовость по факту: панель в корень входит, повторять нечего.
    writeFileSync(callLog, '');
    const third = await deploy(ctx, sha, true);
    expect(reclaimedPaths(readFileSync(callLog, 'utf8'))).not.toContain(sharedCache);
    expect(deployLog(ctx, third)).not.toContain('one-time migration');
  }, 180_000);
});

describe('deploy pipeline E2E (python worker)', () => {
  it('creates a real venv, installs pip deps, and renders a python worker unit', async () => {
    const name = `pybot-${Date.now()}`;
    const ctx = setup('node', name);

    const sha = commitFiles(
      {
        'requirements.txt': '',
        'bot.py': 'print("bot up")\nimport time\ntime.sleep(60)\n',
        'frostdeploy.json': JSON.stringify({
          runtime: 'python',
          role: 'worker',
          build: { command: null, install: 'auto' },
          run: { command: '.venv/bin/python bot.py' },
        }),
      },
      'python worker bot',
    );

    const savedSettle = process.env.FD_WORKER_SETTLE_MS;
    process.env.FD_WORKER_SETTLE_MS = '200';
    try {
      await deploy(ctx, sha);
    } finally {
      if (savedSettle === undefined) delete process.env.FD_WORKER_SETTLE_MS;
      else process.env.FD_WORKER_SETTLE_MS = savedSettle;
    }

    // Real venv, created by the install step in the release dir (reached
    // here through the `current` symlink, same pattern the static/node
    // tests above use to inspect release contents).
    const current = readlinkSync(join(ctx.baseDir, 'current'));
    expect(current).toContain('/releases/');
    expect(existsSync(join(current, '.venv', 'bin', 'python'))).toBe(true);

    const unitPath = join(base, 'units', `fd-${name}.service`);
    expect(existsSync(unitPath)).toBe(true);
    const unit = readFileSync(unitPath, 'utf8');
    expect(unit).toContain('Environment=PYTHONUNBUFFERED=1');
    expect(unit).not.toContain('NODE_ENV');
    // venv's bin must be prepended (first) on PATH so bare `python`/`pip`
    // resolve to it ahead of the system interpreter.
    expect(unit).toContain(`Environment=PATH=${join(ctx.baseDir, 'current', '.venv', 'bin')}:`);
    // Worker: no port, ever.
    expect(unit).not.toContain('Environment=PORT=');

    const proj = ctx.db.select().from(projects).where(eq(projects.id, ctx.projectId)).get();
    expect(proj?.status).toBe('active');
    expect(proj?.port).toBeNull();
  }, 90_000);

  // Кэш зависимостей на настоящем venv: второй деплой того же requirements.txt
  // не должен выполнять установку вообще. Каждый релиз — новый каталог без
  // зависимостей (rsync их исключает), поэтому до кэша каждый деплой пересобирал
  // окружение с нуля — это и есть минуты, из которых складывался мультисервисный
  // деплой. venv при этом НЕ переносится, а сразу создаётся в слоте: в bin/* и
  // pyvenv.cfg зашиты абсолютные пути.
  it('reuses the cached venv on the next deploy instead of rebuilding it', async () => {
    const name = `pycache-${Date.now()}`;
    const ctx = setup('node', name);

    const sha = commitFiles(
      {
        'requirements.txt': '',
        'bot.py': 'import time\nprint("bot up")\ntime.sleep(60)\n',
        'frostdeploy.json': JSON.stringify({
          runtime: 'python',
          role: 'worker',
          build: { command: null, install: 'auto' },
          run: { command: '.venv/bin/python bot.py' },
        }),
      },
      'python worker for the dep cache',
    );

    const savedSettle = process.env.FD_WORKER_SETTLE_MS;
    process.env.FD_WORKER_SETTLE_MS = '200';
    try {
      const first = await deploy(ctx, sha);
      const second = await deploy(ctx, sha, true);

      const logOf = (id: string) =>
        ctx.db
          .select()
          .from(deploymentLogs)
          .where(eq(deploymentLogs.deploymentId, id))
          .all()
          .map((r) => r.chunk)
          .join('\n');

      expect(logOf(first)).toContain('Dependencies: cached for reuse');
      expect(logOf(second)).toContain('Dependencies: reused from cache');

      // Окружение живёт в shared/ и переживает релиз; в релизе — симлинк, по
      // которому и ходит юнит.
      const current = readlinkSync(join(ctx.baseDir, 'current'));
      const venv = join(current, '.venv');
      expect(lstatSync(venv).isSymbolicLink()).toBe(true);
      // Слот — на сервис ('app' у одиночного проекта), как и кэш фреймворков.
      expect(readlinkSync(venv)).toContain(join('shared', '.cache', 'deps', 'app'));
      expect(existsSync(join(venv, 'bin', 'python'))).toBe(true);
    } finally {
      if (savedSettle === undefined) delete process.env.FD_WORKER_SETTLE_MS;
      else process.env.FD_WORKER_SETTLE_MS = savedSettle;
    }
  }, 90_000);

  // Debian ставит python3 без venv/ensurepip (отдельный пакет python3.X-venv).
  // До preflight-а деплой доходил до `python3 -m venv .venv` и умирал посреди
  // install сырым советом CPython (так упал первый живой мультисервис-деплой,
  // Les-Mubles). Теперь — одна человеческая строка ДО начала сборки.
  it('fails BEFORE build with the apt hint when the host lacks python3-venv', async () => {
    const name = `pynovenv-${Date.now()}`;
    const ctx = setup('node', name);

    const sha = commitFiles(
      {
        'requirements.txt': '',
        'bot.py': 'print("bot")',
        'frostdeploy.json': JSON.stringify({
          runtime: 'python',
          role: 'worker',
          build: { command: null, install: 'auto' },
          run: { command: '.venv/bin/python bot.py' },
        }),
      },
      'python worker on a host without venv',
    );

    // Хост без python3.X-venv: `-Im ensurepip` отказывает. Стаб живёт только
    // в этом тесте — сосед выше создаёт НАСТОЯЩИЙ venv настоящим python3.
    makeStub(
      'python3',
      'if [ "$1" = "-Im" ]; then echo "No module named ensurepip" >&2; exit 1; fi\nexit 0',
    );
    const { deploymentId } = enqueueDeploy(ctx.db, {
      projectId: ctx.projectId,
      serverId: 'srv1',
      sha,
      commitMsg: null,
      triggeredBy: 'manual',
      force: false,
    });
    const job = claimNextJob(ctx.db)!;
    try {
      await expect(
        handleDeployJob(ctx.deps, job).finally(() => completeJob(ctx.db, job.id)),
      ).rejects.toThrow(/apt install python3-venv python3-pip/);
    } finally {
      rmSync(join(stubDir, 'python3'), { force: true });
    }

    const dep = ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get();
    expect(dep?.status).toBe('failed');
    // Упали до сборки: до install-команды (и до venv) дело не дошло
    expect(deployLog(ctx, deploymentId)).not.toContain('Python manager: pip');
  });
});

/**
 * Build isolation, and the two ways it used to take a deploy down with it.
 *
 * The live failure: the panel's own unit runs under ProtectSystem=strict, which
 * remounts /etc read-only INSIDE the service's mount namespace. `sudo` changes
 * uid, not mounts — so `useradd` ran as root and still could not create
 * /etc/passwd.lock, failing in 9ms with "cannot lock /etc/passwd; try again
 * later". Nothing about it was transient, and it hit EVERY owner-mode deploy on
 * the panel's host, including a plain HTML site with no build step at all.
 *
 * Fixed at the root in scripts/fd-create-user (the passwd write now happens in
 * the host mount namespace). These two tests cover the pipeline's side: don't
 * ask for a user you have no use for, and don't die when the ask fails.
 */
describe('deploy pipeline E2E (build isolation)', () => {
  let savedBuildHelper: string | undefined;

  beforeEach(() => {
    savedBuildHelper = process.env.FD_BUILD_HELPER;
    process.env.FD_BUILD_HELPER = join(stubDir, 'fd-run-build');
    writeFileSync(callLog, '');
  });

  afterEach(() => {
    if (savedBuildHelper === undefined) delete process.env.FD_BUILD_HELPER;
    else process.env.FD_BUILD_HELPER = savedBuildHelper;
    delete process.env.FD_STUB_FAIL_USERADD;
    delete process.env.FD_STUB_LOCK_ON_OWN;
  });

  it('creates no unix user when there is nothing to install or build', async () => {
    const sha = commitFiles(
      {
        'site/index.html': 'plain html',
        'frostdeploy.json': JSON.stringify({
          kind: 'static',
          build: { command: null, output: 'site', install: 'none' },
        }),
      },
      'plain html, no build',
    );
    const ctx = setup('static', `nobuild-${Date.now()}`);

    const deploymentId = await deploy(ctx, sha);

    expect(ctx.events.some((e) => e.message?.includes('skipping build isolation'))).toBe(true);
    // The account is the point: nothing executes, so nothing needs isolating.
    expect(readFileSync(callLog, 'utf8')).not.toContain('fd-create-user');
    const current = readlinkSync(join(ctx.baseDir, 'current'));
    expect(readFileSync(join(current, 'site', 'index.html'), 'utf8')).toBe('plain html');
    const dep = ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get();
    expect(dep?.status).toBe('success');
  }, 30_000);

  it('falls back to an unisolated build when the user cannot be created', async () => {
    process.env.FD_STUB_FAIL_USERADD = '1';
    const sha = commitFiles(
      {
        'index.src.txt': 'hello',
        'frostdeploy.json': JSON.stringify({
          kind: 'static',
          build: {
            command: 'mkdir -p dist && cp index.src.txt dist/index.html && echo BUILT',
            output: 'dist',
            install: 'none',
          },
        }),
      },
      'site that needs a build',
    );
    const ctx = setup('static', `isofail-${Date.now()}`);

    const deploymentId = await deploy(ctx, sha);

    const dep = ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get();
    expect(dep?.status).toBe('success');
    // Loudly, though: a hardening that stops applying must never do it quietly.
    expect(
      ctx.events.some(
        (e) =>
          e.message?.includes('Build isolation unavailable') &&
          e.message?.includes('cannot create fd-isofail'),
      ),
    ).toBe(true);
    // Fell back to the panel runner rather than half-isolating.
    expect(readFileSync(callLog, 'utf8')).not.toContain('fd-run-build ');
    const logRows = ctx.db
      .select()
      .from(deploymentLogs)
      .where(eq(deploymentLogs.deploymentId, deploymentId))
      .all();
    expect(logRows.map((r) => r.chunk).join('\n')).toContain('BUILT');
  }, 30_000);

  // Регрессия: пока каталог релиза принадлежит сборщику, панель в него не
  // заглядывает. Всё, что она читает или правит в дереве, обязано случиться ДО
  // передачи владения или ПОСЛЕ возврата.
  //
  // Что ломалось на живом сервере до этой правки — два разных симптома с одной
  // причиной:
  //   1) detectInstallPlan не находил package.json и объявлял «ставить нечего»,
  //      деплой шёл дальше БЕЗ node_modules и падал позже, на сборке:
  //        > tsx scripts/generate-content-schema.ts
  //        sh: 1: tsx: not found
  //   2) проверка результата обвиняла успешную сборку в пустом выводе:
  //        Build output dist/ is missing or empty — nothing to serve
  it('reads the tree only while the panel still owns it', async () => {
    process.env.FD_STUB_LOCK_ON_OWN = '1';
    const sha = commitFiles(
      {
        'package.json': JSON.stringify({ name: 'locked', version: '1.0.0', private: true }),
        'package-lock.json': JSON.stringify({
          name: 'locked',
          version: '1.0.0',
          lockfileVersion: 3,
          requires: true,
          packages: { '': { name: 'locked', version: '1.0.0' } },
        }),
        'index.src.txt': 'hello',
        'frostdeploy.json': JSON.stringify({
          kind: 'static',
          build: {
            command: 'mkdir -p dist && cp index.src.txt dist/index.html',
            output: 'dist',
            install: 'auto',
          },
        }),
      },
      'site with a lockfile',
    );
    const ctx = setup('static', `locked-${Date.now()}`);

    const deploymentId = await deploy(ctx, sha);

    const dep = ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get();
    expect(dep?.status).toBe('success');

    const log = ctx.db
      .select()
      .from(deploymentLogs)
      .where(eq(deploymentLogs.deploymentId, deploymentId))
      .all()
      .map((r) => r.chunk)
      .join('\n');

    // Менеджер определён — значит package.json был прочитан ДО передачи владения.
    expect(log).toContain('Package manager: npm');
    expect(log).not.toContain('No dependencies to install');
    // И вывод сборки признан существующим — проверка прошла ПОСЛЕ возврата.
    expect(log).not.toContain('is missing or empty');
    const current = readlinkSync(join(ctx.baseDir, 'current'));
    expect(readFileSync(join(current, 'dist', 'index.html'), 'utf8')).toBe('hello');
  }, 60_000);

  // Тот же инвариант, но в многосервисной ветке: она читает дерево в цикле по
  // сервисам, и порядок «разведка → передача → сборка → возврат → проверка
  // вывода» там свой, отдельный от устаревшей одиночной. Одна правка без другой
  // чинила бы ровно половину проектов.
  it('reads the tree only while the panel still owns it (multi-service branch)', async () => {
    process.env.FD_STUB_LOCK_ON_OWN = '1';
    const pkg = (name: string) => JSON.stringify({ name, version: '1.0.0', private: true });
    const lock = (name: string) =>
      JSON.stringify({
        name,
        version: '1.0.0',
        lockfileVersion: 3,
        requires: true,
        packages: { '': { name, version: '1.0.0' } },
      });
    const sha = commitFiles(
      {
        'site-a/package.json': pkg('site-a'),
        'site-a/package-lock.json': lock('site-a'),
        'site-a/index.src.txt': 'aaa',
        'site-b/package.json': pkg('site-b'),
        'site-b/package-lock.json': lock('site-b'),
        'site-b/index.src.txt': 'bbb',
        'frostdeploy.json': JSON.stringify({
          services: [
            {
              name: 'a',
              runtime: 'static',
              rootDir: 'site-a',
              build: {
                command: 'mkdir -p dist && cp index.src.txt dist/index.html',
                output: 'dist',
                install: 'auto',
              },
            },
            {
              name: 'b',
              runtime: 'static',
              rootDir: 'site-b',
              build: {
                command: 'mkdir -p dist && cp index.src.txt dist/index.html',
                output: 'dist',
                install: 'auto',
              },
            },
          ],
        }),
      },
      'two static services with lockfiles',
    );
    const ctx = setup('static', `locked-multi-${Date.now()}`);

    const deploymentId = await deploy(ctx, sha);

    const dep = ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get();
    expect(dep?.status).toBe('success');

    const log = ctx.db
      .select()
      .from(deploymentLogs)
      .where(eq(deploymentLogs.deploymentId, deploymentId))
      .all()
      .map((r) => r.chunk)
      .join('\n');

    // Каждый сервис разведан ДО передачи владения...
    expect(log).toContain('[a] Package manager: npm');
    expect(log).toContain('[b] Package manager: npm');
    expect(log).not.toContain('No dependencies to install');
    // ...и вывод каждого проверен ПОСЛЕ возврата.
    expect(log).not.toContain('is missing or empty');
    const current = readlinkSync(join(ctx.baseDir, 'current'));
    expect(readFileSync(join(current, 'site-a', 'dist', 'index.html'), 'utf8')).toBe('aaa');
    expect(readFileSync(join(current, 'site-b', 'dist', 'index.html'), 'utf8')).toBe('bbb');
  }, 60_000);

  // Регрессия: кэши пакетных менеджеров и HOME сборки живут в shared/ проекта
  // (см. buildCacheEnv — HOME сервиса read-only, поэтому ~/.npm не годится), а
  // сам shared создаётся панелью под UMask=0027 как 0750 frostdeploy:frostdeploy.
  // Сборщику туда нельзя, и живой деплой умирал на первой же команде:
  //
  //   npm error code EACCES
  //   npm error syscall stat .../shared/.cache/npm/_cacache/...
  //
  // Доступ даёт applyProjectOwnership, и он ОБЯЗАН быть вызван внутри
  // setUpBuildIsolation, а не только на шаге restart — то есть после сборки.
  it('gives the builder access to shared/ before the first build command runs', async () => {
    process.env.FD_STUB_LOCK_ON_OWN = '1';
    const sha = commitFiles(
      {
        'index.src.txt': 'hello',
        'frostdeploy.json': JSON.stringify({
          kind: 'static',
          build: {
            // Ровно то, чем начинается любой пакетный менеджер: создать свой
            // кэш в XDG_CACHE_HOME, который и указывает в shared/.cache.
            command:
              'mkdir -p "$XDG_CACHE_HOME/npm/_cacache" && mkdir -p dist && cp index.src.txt dist/index.html',
            output: 'dist',
            install: 'none',
          },
        }),
      },
      'site whose build writes into the shared cache',
    );
    const ctx = setup('static', `sharedlock-${Date.now()}`);

    // Дерево панели под UMask=0027. Тесты идут одним uid, поэтому «сборщику сюда
    // нельзя» моделируется снятием права записи у владельца — EACCES тот же.
    // shared/data создаётся заранее: ensureLayout делает mkdir -p, и на уже
    // существующем каталоге он ничего не пишет.
    const shared = join(ctx.baseDir, 'shared');
    mkdirSync(join(shared, 'data'), { recursive: true });
    chmodSync(shared, 0o500);
    try {
      const deploymentId = await deploy(ctx, sha);
      const dep = ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get();
      expect(dep?.status).toBe('success');
      // Кэш действительно создан сборщиком внутри shared/.
      expect(existsSync(join(shared, '.cache', 'npm', '_cacache'))).toBe(true);
    } finally {
      chmodSync(shared, 0o700);
    }
  }, 30_000);

  // Регрессия: возврат владения стоял в finally ТОЛЬКО у шага build, а деплой
  // чаще всего падает раньше — на install. Каталог релиза оставался 0750
  // fd-<project>, панель в группе проекта не состоит, и `rm -rf` этого каталога
  // отдавал EACCES. Следствие: следующий деплой, уже подняв сайт и пройдя
  // health check, краснел на последнем шаге «Pruning old releases» — и так
  // каждый раз. Один упавший npm install отравлял проект насовсем.
  it('hands the release tree back when the INSTALL step fails, not just the build', async () => {
    process.env.FD_STUB_LOCK_ON_OWN = '1';
    const sha = commitFiles(
      {
        // Lock-файл не сходится с package.json → `npm ci` падает сразу, без сети.
        'package.json': JSON.stringify({
          name: 'brokenlock',
          version: '1.0.0',
          private: true,
          dependencies: { 'left-pad': '^1.3.0' },
        }),
        'package-lock.json': JSON.stringify({
          name: 'brokenlock',
          version: '1.0.0',
          lockfileVersion: 3,
          requires: true,
          packages: { '': { name: 'brokenlock', version: '1.0.0' } },
        }),
        'index.src.txt': 'never built',
        'frostdeploy.json': JSON.stringify({
          kind: 'static',
          build: {
            command: 'mkdir -p dist && cp index.src.txt dist/index.html',
            output: 'dist',
            install: 'auto',
          },
        }),
      },
      'repo whose npm ci cannot succeed',
    );
    const ctx = setup('static', `installfail-${Date.now()}`);

    await expect(deploy(ctx, sha)).rejects.toThrow();

    // Каталог релиза снова доступен панели. Под FD_STUB_LOCK_ON_OWN его права
    // возвращает именно --build-reclaim, поэтому 0000 здесь означало бы, что
    // возврата не было вовсе.
    const releaseNames = readdirSync(join(ctx.baseDir, 'releases'));
    expect(releaseNames).toHaveLength(1);
    const releaseDir = join(ctx.baseDir, 'releases', releaseNames[0]!);
    expect(statSync(releaseDir).mode & 0o700).not.toBe(0);
    expect(readFileSync(callLog, 'utf8')).toContain('fd-create-user --build-reclaim');

    // И то, ради чего возврат нужен: панель может убрать за собой.
    rmSync(releaseDir, { recursive: true });
  }, 60_000);
});

/**
 * Build-time env vars on the legacy (single-service) owner path (plan Task 2/4).
 *
 * The bug: a static site built on an owner server shipped its PUBLIC_* values
 * empty — the panel wrote them to shared/.env (read by nobody on a static site)
 * but never to the build environment where Vite/Astro bake them in. The fix
 * injects only the framework-public prefixes; a secret must never reach the
 * build, because it lands in fd-run-build's argv (visible in `ps`, §4.3).
 *
 * These tests run under build isolation (FD_BUILD_HELPER set) so the env is
 * passed as argv to the fd-run-build stub and recorded in callLog.
 */
describe('deploy pipeline E2E (build-time env, legacy)', () => {
  let savedBuildHelper: string | undefined;

  beforeEach(() => {
    savedBuildHelper = process.env.FD_BUILD_HELPER;
    process.env.FD_BUILD_HELPER = join(stubDir, 'fd-run-build');
    writeFileSync(callLog, '');
  });

  afterEach(() => {
    if (savedBuildHelper === undefined) delete process.env.FD_BUILD_HELPER;
    else process.env.FD_BUILD_HELPER = savedBuildHelper;
  });

  it('exposes PUBLIC_* to the build but keeps SECRET_* out of it', async () => {
    const sha = commitFiles(
      {
        'index.src.txt': 'hello',
        'frostdeploy.json': JSON.stringify({
          kind: 'static',
          build: {
            command: 'mkdir -p dist && cp index.src.txt dist/index.html',
            output: 'dist',
            install: 'none',
          },
        }),
      },
      'static site with build-time env',
    );
    const ctx = setup('static', `buildenv-${Date.now()}`);
    // Panel-configured vars: one public, one secret.
    ctx.deps.getEnvVars = () => [
      { key: 'PUBLIC_FOO', value: 'pub-value' },
      { key: 'SECRET_BAR', value: 'secret-value' },
    ];

    const deploymentId = await deploy(ctx, sha);
    const dep = ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get();
    expect(dep?.status).toBe('success');

    // fd-run-build ran (install:none, but the build command still does), and its
    // argv is the build environment. PUBLIC_FOO must be there; SECRET_BAR must
    // not — its presence would be a secret leaked to `ps` and the journal.
    const log = readFileSync(callLog, 'utf8');
    expect(log).toContain('fd-run-build ');
    expect(log).toContain('PUBLIC_FOO=pub-value');
    expect(log).not.toContain('SECRET_BAR');
    expect(log).not.toContain('secret-value');

    // shared/.env still carries BOTH (it is the systemd EnvironmentFile; on a
    // static site nobody reads it, but the render path is unchanged).
    const envFile = readFileSync(join(ctx.baseDir, 'shared', '.env'), 'utf8');
    expect(envFile).toContain('PUBLIC_FOO=');
    expect(envFile).toContain('SECRET_BAR=');
  }, 30_000);

  /**
   * DEP-F4, живой прогон 2026-09-03. Маскирование ПО ЗНАЧЕНИЯМ применялось
   * только к строкам лога: та же самая строка отказа уходила в
   * `deployments.error` и в SSE-событие `error` целиком. Секрет без
   * узнаваемого префикса — пароль базы, непрозрачный ключ, — напечатанный
   * упавшей сборкой, оседал в колонке БД открытым текстом навсегда.
   */
  /**
   * MS-F2, живой прогон 2026-09-03. Мультисервисная фикстура объявляла
   * `"build": { "install": "none" }` — то есть «зависимости не ставить», БЕЗ
   * команды, — и умолчание подставляло ей `npm run build`. В `package.json`
   * того каталога скриптов нет вовсе, поэтому деплой падал на
   * `npm error Missing script: "build"`. Через панель это не обходилось
   * никак: `null` в БД означает не «сборки нет», а «возьми умолчание».
   */
  it('умолчание npm run build не запускается, если скрипта build в репозитории нет', async () => {
    const sha = commitFiles(
      {
        // Ни scripts, ни зависимостей — ровно форма fd-test-multiservice.
        'package.json': JSON.stringify({ name: 'no-build', private: true }),
        'dist/index.html': '<!doctype html>ok',
        // Файл БЕЗ build.command: install задан, команда — нет.
        'frostdeploy.json': JSON.stringify({
          kind: 'static',
          build: { install: 'none', output: 'dist' },
        }),
      },
      'repo whose package.json has no build script',
    );
    const ctx = setup('static', `nobuild-${Date.now()}`);

    const deploymentId = await deploy(ctx, sha);
    const log = deployLog(ctx, deploymentId);

    expect(log).toContain('No build step: package.json has no "build" script');
    expect(log).not.toContain('Missing script');
    const row = ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get();
    expect(row?.status).toBe('success');
  }, 30_000);

  /**
   * Обратная сторона: ЯВНУЮ команду проверка не трогает. Владелец её написал —
   * значит отказ обязан быть громким, а не тихо пропущенным шагом.
   */
  it('явно заданная команда запускается даже когда скрипта нет — и падает громко', async () => {
    const sha = commitFiles(
      {
        'package.json': JSON.stringify({ name: 'explicit', private: true }),
        'frostdeploy.json': JSON.stringify({
          kind: 'static',
          build: { command: 'npm run build', output: 'dist', install: 'none' },
        }),
      },
      'repo with an explicit but impossible build command',
    );
    const ctx = setup('static', `explicit-${Date.now()}`);

    await deploy(ctx, sha).catch(() => null);
    const row = ctx.db
      .select()
      .from(deployments)
      .where(eq(deployments.projectId, ctx.projectId))
      .all()
      .find((r) => r.status === 'failed');
    expect(row).toBeDefined();
    expect(row!.error).toMatch(/Missing script|Build step failed/);
  }, 30_000);

  it('значение секрета не протекает в поле ошибки упавшего деплоя', async () => {
    const leak = 'p4ssw0rd-must-not-survive';
    const sha = commitFiles(
      {
        'frostdeploy.json': JSON.stringify({
          kind: 'static',
          build: {
            // Сборка падает, печатая значение — ровно то, от чего заведён redact.
            command: `echo "connect failed: ${leak}" >&2; exit 1`,
            output: 'dist',
            install: 'none',
          },
        }),
      },
      'build that prints a secret and dies',
    );
    const ctx = setup('static', `errleak-${Date.now()}`);
    ctx.deps.getEnvVars = () => [{ key: 'DB_PASSWORD', value: leak }];

    const deploymentId = await deploy(ctx, sha).catch((): string | null => null);
    const row = ctx.db
      .select()
      .from(deployments)
      .where(eq(deployments.projectId, ctx.projectId))
      .all()
      .find((r) => r.status === 'failed');

    expect(row).toBeDefined();
    expect(row!.error).not.toContain(leak);
    expect(row!.error).toContain('***');
    // Лог всегда маскировал — проверяем, что обе записи об одном событии
    // теперь говорят одно и то же.
    if (deploymentId) expect(deployLog(ctx, deploymentId)).not.toContain(leak);
    // И в шину ушло замаскированное.
    expect(ctx.events.some((e) => typeof e.error === 'string' && e.error.includes(leak))).toBe(
      false,
    );
  }, 30_000);
});

/**
 * Framework build caches in shared/ (plan 2026-08-10-framework-build-cache-shared).
 *
 * Astro's optimized-image cache lives in node_modules/.astro and died with
 * every release — the dominant cost of an image-heavy build (386 s CPU cold vs
 * ~14 s warm on Les-Mubles) was paid on every deploy. The pipeline now
 * symlinks the cache into shared/ AFTER install (npm ci recreates
 * node_modules wholesale, so a link made before install would not survive it)
 * and BEFORE build. `cacheDir` has no env override in Astro, hence the
 * symlink rather than another buildCacheEnv line.
 */
describe('deploy pipeline E2E (framework cache)', () => {
  // A repo whose real offline `npm ci` produces the Astro marker the honest
  // way: `astro` is a file: dependency vendored in the repo, so the package
  // dir exists in node_modules after install. NOT a postinstall hook — the
  // pipeline installs with --ignore-scripts on purpose (untrusted install
  // scripts must not run), which is exactly why a hook would prove nothing.
  const astroPkg = JSON.stringify({ name: 'astro', version: '0.0.0' });
  const pkgJson = JSON.stringify({
    name: 'fwcache',
    version: '1.0.0',
    private: true,
    dependencies: { astro: 'file:vendor/astro' },
  });
  const pkgLock = JSON.stringify({
    name: 'fwcache',
    version: '1.0.0',
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': {
        name: 'fwcache',
        version: '1.0.0',
        dependencies: { astro: 'file:vendor/astro' },
      },
      'node_modules/astro': { resolved: 'vendor/astro', link: true },
      'vendor/astro': { version: '0.0.0' },
    },
  });
  const config = (buildExtra: string) =>
    JSON.stringify({
      kind: 'static',
      build: {
        // The build writes an image variant through the (expected) symlink and
        // a content-layer store next to it, then echoes the Option B env var.
        command:
          `echo "img" > node_modules/.astro/assets/img-1.webp && ` +
          `echo "store" > node_modules/.astro/data-store.json && ` +
          `echo "FDC=$FD_BUILD_CACHE_DIR" && ` +
          buildExtra +
          `mkdir -p dist && echo ok > dist/index.html`,
        output: 'dist',
        install: 'auto',
      },
    });

  it('links the Astro cache into shared/ after npm ci, shares assets but never data-store.json, and keeps the cache across releases', async () => {
    const sha1 = commitFiles(
      {
        'package.json': pkgJson,
        'package-lock.json': pkgLock,
        'vendor/astro/package.json': astroPkg,
        'frostdeploy.json': config(''),
      },
      'astro-like site, release 1',
    );
    const ctx = setup('static', `fwcache-${Date.now()}`);

    const deploymentId = await deploy(ctx, sha1);
    const dep = ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get();
    expect(dep?.status).toBe('success');

    const sharedAstro = join(ctx.baseDir, 'shared', '.cache', 'framework', 'app', 'astro');
    const release1 = readlinkSync(join(ctx.baseDir, 'current'));
    const inTree = join(release1, 'node_modules', '.astro', 'assets');

    // The in-tree path is a symlink pointing into shared/. It exists in the
    // final tree even though the real `npm ci` recreated node_modules
    // wholesale — i.e. the link was made AFTER install, which is the entire
    // ordering the feature depends on.
    expect(lstatSync(inTree).isSymbolicLink()).toBe(true);
    expect(readlinkSync(inTree)).toBe(sharedAstro);

    // The build wrote through the link: the variant is physically in shared/.
    expect(readFileSync(join(sharedAstro, 'img-1.webp'), 'utf8').trim()).toBe('img');

    // data-store.json describes ONE commit's content collections — it stays a
    // real file inside the release and never lands in shared/.
    const store = join(release1, 'node_modules', '.astro', 'data-store.json');
    expect(lstatSync(store).isFile()).toBe(true);
    expect(existsSync(join(sharedAstro, 'data-store.json'))).toBe(false);

    // The deploy log says the link happened (the tripwire against the cache
    // silently no longer applying) and the Option B env var reached the build.
    const log = ctx.db
      .select()
      .from(deploymentLogs)
      .where(eq(deploymentLogs.deploymentId, deploymentId))
      .all()
      .map((r) => r.chunk)
      .join('\n');
    expect(log).toContain('Framework cache: astro -> shared');
    expect(log).toContain(`FDC=${join(ctx.baseDir, 'shared', '.cache', 'framework', 'app')}`);

    // Release 2 — different build output. Its fresh npm ci wipes node_modules
    // again; the cache in shared/ must survive and accumulate.
    const sha2 = commitFiles(
      {
        'package.json': pkgJson,
        'package-lock.json': pkgLock,
        'vendor/astro/package.json': astroPkg,
        'frostdeploy.json': config('echo "img" > node_modules/.astro/assets/img-2.webp && '),
      },
      'astro-like site, release 2',
    );
    await deploy(ctx, sha2);

    const release2 = readlinkSync(join(ctx.baseDir, 'current'));
    expect(release2).not.toBe(release1);
    // Both variants live in shared/: release 1's survived release 2's install.
    expect(existsSync(join(sharedAstro, 'img-1.webp'))).toBe(true);
    expect(existsSync(join(sharedAstro, 'img-2.webp'))).toBe(true);
    // And the new release sees the warm cache through its own symlink.
    expect(existsSync(join(release2, 'node_modules', '.astro', 'assets', 'img-1.webp'))).toBe(true);
  }, 90_000);
});

/**
 * Отмена деплоя (кооперативная, до точки невозврата).
 *
 * Что здесь на самом деле проверяется — не «статус стал cancelled», а три вещи,
 * которые нельзя увидеть под моками:
 *
 *   1) команда действительно УБИТА, а не досмотрена до конца: сборка спит 30 с,
 *      а тест обязан уложиться в 15 с (сигнал бьёт по группе процессов —
 *      spawn.ts killGroup, иначе `sleep` пережил бы своего родителя);
 *   2) дерево релиза возвращено панели РОВНО ОДИН раз — тем же
 *      finishBuildIsolation, через который уходит любая другая ошибка сборки
 *      (под FD_STUB_LOCK_ON_OWN невозврат виден как каталог 0000, который
 *      панель не может удалить);
 *   3) недостроенный релиз убран, а живой сайт не тронут вовсе.
 */
describe('deploy pipeline E2E (cancellation)', () => {
  let savedBuildHelper: string | undefined;

  beforeEach(() => {
    savedBuildHelper = process.env.FD_BUILD_HELPER;
    process.env.FD_BUILD_HELPER = join(stubDir, 'fd-run-build');
    process.env.FD_STUB_LOCK_ON_OWN = '1';
    writeFileSync(callLog, '');
    writeFileSync(process.env.FD_STUB_LOCK_DIR!, '');
  });

  afterEach(() => {
    if (savedBuildHelper === undefined) delete process.env.FD_BUILD_HELPER;
    else process.env.FD_BUILD_HELPER = savedBuildHelper;
    delete process.env.FD_STUB_LOCK_ON_OWN;
    _clearRegistry();
  });

  it('kills the build mid-flight, marks the deploy cancelled and removes the half-built release', async () => {
    const sha = commitFiles(
      {
        'index.src.txt': 'never activated',
        'frostdeploy.json': JSON.stringify({
          kind: 'static',
          build: {
            // Оба маркера идут в stdout, то есть в лог деплоя: первый —
            // «сборка реально пошла», второй — «сборка дошла до конца», чего
            // случиться не должно. Досмотреть эти 30 секунд тест не может: у
            // него бюджет 15.
            command:
              'echo BUILD_STARTED && sleep 30 && echo BUILD_FINISHED && ' +
              'mkdir -p dist && cp index.src.txt dist/index.html',
            output: 'dist',
            install: 'none',
          },
        }),
      },
      'site whose build never finishes',
    );
    const ctx = setup('static', `cancel-build-${Date.now()}`);

    const { deploymentId, done } = startDeploy(ctx, sha);
    // Явный бюджет ниже бюджета теста: иначе на регрессии сработает таймаут
    // vitest'а, а не помощник, и дамп лога — единственную полезную здесь
    // диагностику — никто не увидит.
    await waitForLog(ctx, deploymentId, 'BUILD_STARTED', 8_000);
    expect(requestCancel(deploymentId)).toBe(true);

    // Отмена — не отказ: джоб завершается штатно, наверх ничего не летит.
    await expect(done).resolves.toBeUndefined();

    const dep = ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get();
    expect(dep?.status).toBe('cancelled');
    expect(dep?.finishedAt).toBeTruthy();
    expect(dep?.durationMs).toBeGreaterThanOrEqual(0);

    // Проект возвращён в исходное состояние, а не покрашен в 'error'.
    const proj = ctx.db.select().from(projects).where(eq(projects.id, ctx.projectId)).get();
    expect(proj?.status).toBe('created'); // деплоя у него ещё не было ни одного
    expect(proj?.currentSha).toBeNull();

    // Недостроенный релиз убран, симлинка `current` не появилось.
    expect(readdirSync(join(ctx.baseDir, 'releases'))).toHaveLength(0);
    expect(existsSync(join(ctx.baseDir, 'current'))).toBe(false);

    // Дерево возвращено панели. Здесь это именно факт вызова: сборку убили
    // посреди работы, так что снимающий права `chmod 0000` в стабе выполниться
    // не успел, и каталог был бы удаляем в любом случае. Настоящая проверка
    // «без возврата тут EACCES» — в тесте отмены на install ниже, где команда
    // успевает закрыть каталог за собой.
    expect(readFileSync(callLog, 'utf8')).toContain('fd-create-user --build-reclaim');
    // Гарантированное убийство удалённой сборки (task П2, ROADMAP §3.10):
    // verb вызван ДО возврата дерева панели, best-effort, для build-owner'а
    // именно этого деплоя.
    const calls = readFileSync(callLog, 'utf8');
    expect(calls).toMatch(/fd-run-build --build-kill fd-cancel-build-/);
    // Порядок (review F5, task П2): --build-kill ДО --build-reclaim, а не
    // просто «оба вызваны где-то» — --build-reclaim гонится с ещё живой
    // (stdin-фид) удалённой сборкой, если её убить не успели первой
    // (F3: killBuildIfCancelled стоит впереди finishDepSlots/
    // finishBuildIsolation в самом коде пайплайна; здесь фиксируем это же
    // порядком фактических вызовов хелперов).
    const killIdx = calls.indexOf('fd-run-build --build-kill');
    const reclaimIdx = calls.indexOf('fd-create-user --build-reclaim');
    expect(killIdx).toBeGreaterThanOrEqual(0);
    expect(reclaimIdx).toBeGreaterThanOrEqual(0);
    expect(killIdx).toBeLessThan(reclaimIdx);

    const log = deployLog(ctx, deploymentId);
    expect(log).toContain('Деплой отменён');
    expect(log).not.toContain('BUILD_FINISHED'); // сборка не досчиталась до конца
    // Терминальное 'cancelled' обязано нести deploymentId (финальное ревью,
    // I3): шина адресуется по projectId, и без имени деплоя это событие
    // закрывало бы и консоль, открытую на другом (например, очередном) деплое
    // того же проекта — фильтр в routes/deploys.ts отличает их только по нему.
    const cancelledEvents = ctx.events.filter(
      (e) => e.type === 'status' && (e as { status?: string }).status === 'cancelled',
    );
    expect(cancelledEvents).toHaveLength(1);
    expect((cancelledEvents[0] as { deploymentId?: string }).deploymentId).toBe(deploymentId);
    // И ни одной ошибки: отменённый деплой не failed.
    expect(ctx.events.some((e) => e.type === 'error')).toBe(false);
  }, 15_000);

  // Review finding F1b (task П2): the SAME cancelSignal can be aborted for
  // two unrelated reasons — an actual user cancel (requestCancel) and a
  // stale handler getting superseded because a fresh one registered under
  // the SAME deploymentId (the real-world trigger is a lease-sweep
  // re-dispatch racing a handler that has not unregistered yet;
  // `registerDeploy` called directly here is the smallest reproduction).
  // Only the first may kill the build's remote processes — killing on
  // supersession would tear down a build a fresh handler might still rely
  // on. build-user/runtime-user being the SAME account (build-isolation.md
  // §1) makes an unconditional kill actively dangerous, not just wasteful.
  it('does NOT call --build-kill when superseded (lease-sweep re-dispatch), only on an actual user cancel', async () => {
    const sha = commitFiles(
      {
        'index.src.txt': 'never activated',
        'frostdeploy.json': JSON.stringify({
          kind: 'static',
          build: {
            command: 'echo BUILD_STARTED && sleep 30',
            output: 'dist',
            install: 'none',
          },
        }),
      },
      'site whose build gets superseded, not user-cancelled',
    );
    const ctx = setup('static', `cancel-supersede-${Date.now()}`);

    const { deploymentId, done } = startDeploy(ctx, sha);
    await waitForLog(ctx, deploymentId, 'BUILD_STARTED', 8_000);

    // Simulate the re-dispatch: a fresh handler registers under the SAME
    // deploymentId. This aborts the (this) stale handler's signal with
    // CANCEL_REASON_SUPERSEDED — nobody called requestCancel, so it is NOT
    // CANCEL_REASON_USER.
    registerDeploy(deploymentId);

    // The stale handler's own local command still dies — spawn.ts kills the
    // process group on ANY abort regardless of reason, and that part is
    // unconditionally correct: a superseded handler must stop touching the
    // tree either way. Losing the signal ownership check in
    // unregisterDeploy means this handler's own run ends in a generic
    // failure (not a clean "cancelled" — wasCancelRequested looks at the
    // CURRENT registry entry, which by now belongs to the fresh handler),
    // which is exactly why `done` rejects here rather than resolving.
    await expect(done).rejects.toThrow();

    const calls = readFileSync(callLog, 'utf8');
    expect(calls).not.toContain('fd-run-build --build-kill');
    // Sanity: the tree still went back to the panel — only the KILL is
    // reason-gated, finishBuildIsolation itself is unconditional on abort.
    expect(calls).toContain('fd-create-user --build-reclaim');
  }, 15_000);

  it('cancels during install: build never starts, tree handed back, no release left', async () => {
    const sha = commitFiles(
      {
        'package.json': JSON.stringify({ name: 'cancelinst', version: '1.0.0', private: true }),
        'package-lock.json': JSON.stringify({
          name: 'cancelinst',
          version: '1.0.0',
          lockfileVersion: 3,
          requires: true,
          packages: { '': { name: 'cancelinst', version: '1.0.0' } },
        }),
        'index.src.txt': 'never built',
        'frostdeploy.json': JSON.stringify({
          kind: 'static',
          build: {
            command: 'echo BUILD_RAN && mkdir -p dist && cp index.src.txt dist/index.html',
            output: 'dist',
            install: 'auto',
          },
        }),
      },
      'site cancelled while installing',
    );
    const ctx = setup('static', `cancel-install-${Date.now()}`);

    const { deploymentId, done } = startDeploy(ctx, sha);
    // Отмена приходит внутри шага install — сразу после передачи дерева
    // сборщику. Дальше не важно, успел ли `npm ci` закончиться: следующая
    // команда с тем же signal (линковка кэшей, затем сборка) отказывается
    // стартовать, потому что signal уже aborted (spawn.ts, ранний reject).
    await waitForLog(ctx, deploymentId, 'Build runs as fd-');
    expect(requestCancel(deploymentId)).toBe(true);

    await expect(done).resolves.toBeUndefined();

    const dep = ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get();
    expect(dep?.status).toBe('cancelled');

    const log = deployLog(ctx, deploymentId);
    expect(log).toContain('Деплой отменён');
    expect(log).not.toContain('BUILD_RAN'); // до сборки дело не дошло

    expect(readFileSync(callLog, 'utf8')).toContain('fd-create-user --build-reclaim');
    expect(readdirSync(join(ctx.baseDir, 'releases'))).toHaveLength(0);
    expect(existsSync(join(ctx.baseDir, 'current'))).toBe(false);
  }, 60_000);

  // Многосервисная ветка + живой сайт под отменой.
  //
  // Здесь всё то же самое, но у проекта УЖЕ есть работающий релиз, и отмена
  // обязана его не заметить: `current` остаётся на прежнем каталоге, статус
  // проекта возвращается в 'active', а не в 'created'. И отдельно — строки
  // services: пережившие деплой возвращаются в 'active', а созданная ИМЕННО
  // этим деплоем уходит в 'created'. Отдать ей 'active' значило бы показать
  // зелёным сервис, которому не ставили ни юнита, ни релиза.
  it('cancels a multi-service redeploy without touching the live release, and never greens a service it just created', async () => {
    const staticSvc = (name: string, marker: string) => ({
      name,
      runtime: 'static',
      rootDir: `site-${name}`,
      build: { command: marker, output: 'dist', install: 'none' },
    });
    const fastBuild = 'mkdir -p dist && cp index.src.txt dist/index.html';
    const ctx = setup('static', `cancel-multi-${Date.now()}`);

    // Релиз 1: два сервиса, обычный успешный деплой.
    const sha1 = commitFiles(
      {
        'site-a/index.src.txt': 'aaa',
        'site-b/index.src.txt': 'bbb',
        'frostdeploy.json': JSON.stringify({
          services: [staticSvc('a', fastBuild), staticSvc('b', fastBuild)],
        }),
      },
      'two static services, release 1',
    );
    await deploy(ctx, sha1);
    const liveRelease = readlinkSync(join(ctx.baseDir, 'current'));
    expect(readFileSync(join(liveRelease, 'site-a', 'dist', 'index.html'), 'utf8')).toBe('aaa');

    // Релиз 2 добавляет третий сервис, сборка которого не заканчивается.
    const sha2 = commitFiles(
      {
        'site-c/index.src.txt': 'ccc',
        'frostdeploy.json': JSON.stringify({
          services: [
            staticSvc('a', fastBuild),
            staticSvc('b', fastBuild),
            staticSvc('c', 'echo C_BUILD_STARTED && sleep 30'),
          ],
        }),
      },
      'three static services, release 2',
    );

    const { deploymentId, done } = startDeploy(ctx, sha2);
    await waitForLog(ctx, deploymentId, 'C_BUILD_STARTED', 20_000);
    expect(requestCancel(deploymentId)).toBe(true);
    await expect(done).resolves.toBeUndefined();

    const dep = ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get();
    expect(dep?.status).toBe('cancelled');

    // Живой сайт не тронут: тот же каталог, то же содержимое.
    expect(readlinkSync(join(ctx.baseDir, 'current'))).toBe(liveRelease);
    expect(readFileSync(join(liveRelease, 'site-a', 'dist', 'index.html'), 'utf8')).toBe('aaa');
    // Недостроенный релиз 2 удалён — остался ровно один каталог, живой.
    expect(readdirSync(join(ctx.baseDir, 'releases'))).toHaveLength(1);

    const proj = ctx.db.select().from(projects).where(eq(projects.id, ctx.projectId)).get();
    expect(proj?.status).toBe('active'); // currentSha есть → проект жив
    expect(proj?.currentSha).toBe(sha1);

    const rows = ctx.db.select().from(services).where(eq(services.projectId, ctx.projectId)).all();
    expect(rows.find((r) => r.name === 'a')?.status).toBe('active');
    expect(rows.find((r) => r.name === 'b')?.status).toBe('active');
    // Создана этим же деплоем и никогда не деплоилась.
    expect(rows.find((r) => r.name === 'c')?.status).toBe('created');
  }, 60_000);

  // Точка невозврата, строка 1: markUncancellable.
  //
  // Отмену надо застать ПОСЛЕ активации, но пока деплой ещё идёт (иначе
  // requestCancel вернёт false просто потому, что реестр уже пуст, и тест
  // ничего не докажет). Окно даёт worker: его health check после активации
  // выжидает settle-паузу, и её длительность управляется извне.
  it('refuses to cancel once the release is activated (markUncancellable), and the deploy still succeeds', async () => {
    const name = `cancel-late-ponr-${Date.now()}`;
    const ctx = setup('node', name);
    const sha = commitFiles(
      {
        'bot.js': 'console.log("bot")',
        'frostdeploy.json': JSON.stringify({
          build: { command: null, install: 'none' },
          run: { command: 'node bot.js' },
          runtime: 'node',
          role: 'worker',
        }),
      },
      'worker bot, cancelled too late',
    );

    const savedSettle = process.env.FD_WORKER_SETTLE_MS;
    process.env.FD_WORKER_SETTLE_MS = '1500';
    try {
      const { deploymentId, done } = startDeploy(ctx, sha);
      // Шаг health check начинается уже ПОСЛЕ activateRelease — симлинк
      // переставлен, живой сайт это уже новый релиз.
      await waitForLog(ctx, deploymentId, '==> Health check', 20_000);

      // Реестр ещё держит деплой (unregisterDeploy будет только в finally), но
      // отменять уже нечего — и API обязан ответить именно «поздно».
      expect(requestCancel(deploymentId)).toBe(false);

      await expect(done).resolves.toBeUndefined();

      const dep = ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get();
      expect(dep?.status).toBe('success');
      const proj = ctx.db.select().from(projects).where(eq(projects.id, ctx.projectId)).get();
      expect(proj?.status).toBe('active');
      expect(proj?.currentSha).toBe(sha);
      expect(existsSync(join(ctx.baseDir, 'current'))).toBe(true);
      expect(deployLog(ctx, deploymentId)).not.toContain('Деплой отменён');
    } finally {
      if (savedSettle === undefined) delete process.env.FD_WORKER_SETTLE_MS;
      else process.env.FD_WORKER_SETTLE_MS = savedSettle;
    }
  }, 30_000);

  // Точка невозврата, строка 2: `if (cancelSignal.aborted) throw`.
  //
  // Единственный случай, когда отмену НЕКОМУ принести наверх: убивать нечего.
  // Проект без установки и без команды сборки не запускает ни одной команды с
  // signal после шага install, поэтому отмена, пришедшая на шаге env, может
  // сработать только сама — проверкой в точке невозврата.
  //
  // Отмена запрашивается из обработчика событий, а не по опросу лога: шаг env
  // занимает единицы миллисекунд, и любой поллинг тут превращается в гонку.
  it('honours a cancel that no running command can carry: the point-of-no-return check throws it', async () => {
    const sha = commitFiles(
      {
        'site/index.html': 'plain html',
        'frostdeploy.json': JSON.stringify({
          kind: 'static',
          build: { command: null, output: 'site', install: 'none' },
        }),
      },
      'plain html, nothing to kill',
    );
    const ctx = setup('static', `cancel-ponr-${Date.now()}`);

    let deploymentId = '';
    let cancelResult: boolean | null = null;
    const pushEvent = ctx.deps.onEvent;
    ctx.deps.onEvent = (projectId, event) => {
      pushEvent(projectId, event);
      if (
        cancelResult === null &&
        event.type === 'step' &&
        event.step === 'env' &&
        event.status === 'running'
      ) {
        cancelResult = requestCancel(deploymentId);
      }
    };

    const started = startDeploy(ctx, sha);
    deploymentId = started.deploymentId;
    await expect(started.done).resolves.toBeUndefined();

    // Отмена была принята (деплой ещё не прошёл точку невозврата)...
    expect(cancelResult).toBe(true);
    // ...и сработала, хотя обрывать было нечего.
    const dep = ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get();
    expect(dep?.status).toBe('cancelled');

    const log = deployLog(ctx, deploymentId);
    expect(log).toContain('Деплой отменён');
    // Ни одна команда не была убита — иначе это доказывало бы signal, а не
    // проверку в точке невозврата.
    expect(log).not.toContain('Command aborted');
    expect(log).toContain('No build step (build.command = null)');

    // Релиз не активирован и убран.
    expect(readdirSync(join(ctx.baseDir, 'releases'))).toHaveLength(0);
    expect(existsSync(join(ctx.baseDir, 'current'))).toBe(false);
    const proj = ctx.db.select().from(projects).where(eq(projects.id, ctx.projectId)).get();
    expect(proj?.status).toBe('created');
  }, 30_000);

  it('is too late once the deploy has finished: requestCancel returns false and the deploy stays success', async () => {
    const sha = commitFiles(
      {
        'index.src.txt': 'hello',
        'frostdeploy.json': JSON.stringify({
          kind: 'static',
          build: {
            command: 'mkdir -p dist && cp index.src.txt dist/index.html',
            output: 'dist',
            install: 'none',
          },
        }),
      },
      'ordinary fast site',
    );
    const ctx = setup('static', `cancel-late-${Date.now()}`);

    const deploymentId = await deploy(ctx, sha);

    // Реестр пуст (внешний finally снял регистрацию), поэтому отмена уже
    // невозможна — и это именно то, что должно увидеть API.
    expect(requestCancel(deploymentId)).toBe(false);
    const dep = ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get();
    expect(dep?.status).toBe('success');
    expect(
      readFileSync(join(readlinkSync(join(ctx.baseDir, 'current')), 'dist', 'index.html'), 'utf8'),
    ).toBe('hello');
  }, 30_000);
});

/**
 * Env changes and the same-SHA build (plan 2026-08-12-env-redeploy, Task 2).
 *
 * A PUBLIC_* value is COMPILED INTO the bundle, so editing it changes the
 * output of an unchanged SHA. The old build-skip answered "already deployed"
 * to exactly that request and left the site serving the previous value, with
 * nothing in the UI to say why. These tests pin the three moving parts:
 * the env-aware skip, the build-exposed opt-in for non-prefixed keys, and the
 * asymmetry in log redaction (public readable, everything else masked).
 *
 * Env vars go in through the REAL setProjectEnvVars, not a stub: the skip
 * decision reads `projects.env_updated_at`, which only production code writes,
 * so a stubbed getEnvVars would test nothing about the marker.
 */
describe('deploy pipeline E2E (env change → same-SHA rebuild)', () => {
  let savedBuildHelper: string | undefined;

  beforeEach(() => {
    // Build isolation on: the build env is then argv to the fd-run-build stub,
    // which records it in callLog — the only view of the build environment that
    // is NOT filtered through the log redactor.
    savedBuildHelper = process.env.FD_BUILD_HELPER;
    process.env.FD_BUILD_HELPER = join(stubDir, 'fd-run-build');
    writeFileSync(callLog, '');
  });

  afterEach(() => {
    if (savedBuildHelper === undefined) delete process.env.FD_BUILD_HELPER;
    else process.env.FD_BUILD_HELPER = savedBuildHelper;
  });

  /** A static site whose build prints `marker` and one env var's value. */
  function staticSite(marker: string, varName: string): string {
    return commitFiles(
      {
        'index.src.txt': 'hello',
        'frostdeploy.json': JSON.stringify({
          kind: 'static',
          build: {
            command:
              `mkdir -p dist && cp index.src.txt dist/index.html && ` +
              `echo "${marker}" && echo "${varName}=[$${varName}]"`,
            output: 'dist',
            install: 'none',
          },
        }),
      },
      `env-change site ${marker}`,
    );
  }

  function withRealEnv(ctx: TestCtx): TestCtx {
    ctx.deps.getEnvVars = (projectId, serviceId) =>
      getDecryptedEnvVars(ctx.db, projectId, serviceId);
    return ctx;
  }

  const skipped = (ctx: TestCtx) => ctx.events.some((e) => e.message?.includes('skipping build'));

  it('rebuilds the same SHA after an env change, and only then', async () => {
    const sha = staticSite('BUILT-MARKER', 'PUBLIC_X');
    const ctx = withRealEnv(setup('static', `envchange-${Date.now()}`));

    const first = await deploy(ctx, sha);
    expect(deployLog(ctx, first)).toContain('BUILT-MARKER');

    // Nothing touched yet (env_updated_at is NULL) — the classic skip stands.
    ctx.events.length = 0;
    const second = await deploy(ctx, sha);
    expect(skipped(ctx)).toBe(true);
    expect(deployLog(ctx, second)).not.toContain('BUILT-MARKER');

    setProjectEnvVars(ctx.db, ctx.projectId, [
      { key: 'PUBLIC_X', value: 'first-public-value', isSecret: false },
    ]);

    // The marker and started_at are both millisecond-precision, and the tie
    // rule is >= (a same-ms write counts as "changed" — one redundant rebuild
    // beats a stale skip). Under full-suite load the third deploy can start
    // within the same ms as the write above, which keeps the marker
    // "unconsumed" and flips the fourth deploy from skip to rebuild. A few ms
    // of separation makes the fourth leg deterministic without weakening what
    // this test pins.
    await new Promise((r) => setTimeout(r, 5));

    ctx.events.length = 0;
    const third = await deploy(ctx, sha);
    expect(skipped(ctx)).toBe(false);
    const thirdLog = deployLog(ctx, third);
    expect(thirdLog).toContain('Env variables changed since the last deploy — rebuilding same SHA');
    // The build actually ran (its own stdout, not just our log line)...
    expect(thirdLog).toContain('BUILT-MARKER');
    // ...with the new value in it.
    expect(thirdLog).toContain('PUBLIC_X=[first-public-value]');

    // The rebuild consumed the change: the marker is now older than the last
    // successful deploy, so the next same-SHA request skips again.
    ctx.events.length = 0;
    const fourth = await deploy(ctx, sha);
    expect(skipped(ctx)).toBe(true);
    expect(deployLog(ctx, fourth)).not.toContain('BUILT-MARKER');
  }, 60_000);

  it('deleting the last env var also counts as a change (marker, not row count)', async () => {
    const sha = staticSite('BUILT-DEL', 'PUBLIC_GONE');
    const ctx = withRealEnv(setup('static', `envdel-${Date.now()}`));

    setProjectEnvVars(ctx.db, ctx.projectId, [
      { key: 'PUBLIC_GONE', value: 'value-to-remove', isSecret: false },
    ]);
    const first = await deploy(ctx, sha);
    expect(deployLog(ctx, first)).toContain('PUBLIC_GONE=[value-to-remove]');

    // Full replace down to zero rows: no env_variables row is left to carry a
    // timestamp, which is exactly why the marker lives on `projects`.
    setProjectEnvVars(ctx.db, ctx.projectId, []);

    ctx.events.length = 0;
    const second = await deploy(ctx, sha);
    expect(skipped(ctx)).toBe(false);
    expect(deployLog(ctx, second)).toContain('PUBLIC_GONE=[]');
  }, 60_000);

  // A build takes minutes and reads its env near the START; `finished_at` is
  // stamped at the very end. An owner who hits Save while the build runs writes
  // a marker that is newer than the env the build read, but OLDER than
  // finished_at — so comparing against the finish would skip the next same-SHA
  // deploy and leave the site on values the owner already changed. The
  // predicate compares against started_at for exactly this window.
  it('rebuilds when the env was written DURING the previous build', async () => {
    const sha = staticSite('BUILT-MID', 'PUBLIC_MID');
    const ctx = withRealEnv(setup('static', `envmid-${Date.now()}`));

    // Save fires on the first env read that happens after the deploy has been
    // marked started — i.e. inside the window — and AFTER the rows for that
    // read are captured, so the running build genuinely does not see it.
    let written = false;
    const readEnv = ctx.deps.getEnvVars;
    ctx.deps.getEnvVars = (projectId, serviceId) => {
      const rows = readEnv(projectId, serviceId);
      const running = ctx.db
        .select()
        .from(deployments)
        .where(eq(deployments.status, 'building'))
        .get();
      if (!written && running?.startedAt) {
        setProjectEnvVars(ctx.db, ctx.projectId, [
          { key: 'PUBLIC_MID', value: 'written-mid-build', isSecret: false },
        ]);
        written = true;
      }
      return rows;
    };

    const first = await deploy(ctx, sha);
    expect(written).toBe(true);
    // The running build shipped the OLD (absent) value — that is the premise.
    expect(deployLog(ctx, first)).toContain('PUBLIC_MID=[]');
    const firstRow = ctx.db.select().from(deployments).where(eq(deployments.id, first)).get()!;
    const mark = ctx.db.select().from(projects).where(eq(projects.id, ctx.projectId)).get()!
      .envUpdatedAt!;
    // Pin the window itself, or the test could pass for the wrong reason.
    expect(mark > firstRow.startedAt!).toBe(true);
    expect(mark < firstRow.finishedAt!).toBe(true);

    ctx.events.length = 0;
    const second = await deploy(ctx, sha);
    expect(skipped(ctx)).toBe(false);
    expect(deployLog(ctx, second)).toContain('PUBLIC_MID=[written-mid-build]');
  }, 60_000);

  it('passes a NON-prefixed var to the build only when buildExposed is ticked', async () => {
    const sha = staticSite('BUILT-FLAG', 'APP_API_BASE');
    const ctx = withRealEnv(setup('static', `buildflag-${Date.now()}`));
    const value = 'https://api.example.test/v1';

    // Same key, same value, box unticked: not a framework prefix, so it must
    // stay out of the build environment (that env is argv to sudo — `ps`).
    setProjectEnvVars(ctx.db, ctx.projectId, [
      { key: 'APP_API_BASE', value, isSecret: false, buildExposed: false },
    ]);
    const before = readFileSync(callLog, 'utf8').length;
    const first = await deploy(ctx, sha);
    expect(readFileSync(callLog, 'utf8').slice(before)).not.toContain('APP_API_BASE=');
    expect(deployLog(ctx, first)).toContain('APP_API_BASE=[]');

    // Owner ticks the box (which also bumps the marker, so the same SHA
    // rebuilds — the two halves of this feature meeting).
    setProjectEnvVars(ctx.db, ctx.projectId, [
      { key: 'APP_API_BASE', value, isSecret: false, buildExposed: true },
    ]);
    const between = readFileSync(callLog, 'utf8').length;
    const second = await deploy(ctx, sha);
    expect(readFileSync(callLog, 'utf8').slice(between)).toContain(`APP_API_BASE=${value}`);
    // Present in the build, but STILL masked in the log: the flag says the
    // build may read it, not that it is public.
    expect(deployLog(ctx, second)).toContain('APP_API_BASE=[***]');
  }, 60_000);

  it('leaves a PUBLIC_ value readable in the log while a secret stays masked', async () => {
    const metrika = '91234567890';
    const secret = 'super-secret-token-value';
    const sha = commitFiles(
      {
        'index.src.txt': 'hello',
        'frostdeploy.json': JSON.stringify({
          kind: 'static',
          build: {
            command:
              `mkdir -p dist && cp index.src.txt dist/index.html && ` +
              `echo "metrika=$PUBLIC_METRIKA_ID" && ` +
              // A build tool echoing a value it read from .env — the leak the
              // value-masking exists for (AUDIT Zone B/C).
              `echo "leak=${secret}"`,
            output: 'dist',
            install: 'none',
          },
        }),
      },
      'redaction site',
    );
    const ctx = withRealEnv(setup('static', `redact-${Date.now()}`));
    setProjectEnvVars(ctx.db, ctx.projectId, [
      { key: 'PUBLIC_METRIKA_ID', value: metrika, isSecret: false },
      { key: 'SECRET_TOKEN', value: secret, isSecret: true },
    ]);

    const deploymentId = await deploy(ctx, sha);
    const log = deployLog(ctx, deploymentId);

    // The whole point: an owner must be able to read back WHICH analytics id
    // was baked in. Masking it made the log useless for verification while
    // protecting a value the bundle publishes anyway.
    expect(log).toContain(`metrika=${metrika}`);
    // The secret is still masked, in the same log, from the same build.
    expect(log).toContain('leak=***');
    expect(log).not.toContain(secret);
  }, 60_000);
});

/**
 * Персональный пользователь РАНТАЙМА и миграция на него (QA F-22, 2026-08-29).
 *
 * Находка: `unix_user` не выдавался, когда панель и сайты живут на одном хосте
 * (`servers.is_local = 1`), потому что это условие читали как «машина
 * разработчика». На стенде 148.253.209.181 (rc.93) это дало юниты с
 * `User=frostdeploy` — сайты работали от учётной записи ПАНЕЛИ и могли читать
 * `/opt/frostdeploy/.env` (ключ шифрования SSH-ключей, GitHub-токенов, паролей
 * баз) и `data.db`. Сборка при этом была изолирована честно: `fd-<project>`
 * существовал и владел группой релиза — не изолирован был ровно рантайм.
 *
 * Все три теста ниже гоняют проект БЕЗ `run_user` и БЕЗ `unix_user` — то есть
 * ровно ту строку в БД, что лежит на стенде. До правки первый из них видел в
 * юните `User=frostdeploy`.
 */
describe('deploy pipeline E2E (per-site runtime user, F-22)', () => {
  let savedBuildHelper: string | undefined;

  const nodeApp = {
    'server.js': 'console.log("srv")',
    'frostdeploy.json': JSON.stringify({
      kind: 'node',
      build: { command: null, install: 'none' },
      run: { command: 'node server.js', healthcheckPath: '/health' },
    }),
  };

  beforeEach(() => {
    savedBuildHelper = process.env.FD_BUILD_HELPER;
    process.env.FD_BUILD_HELPER = join(stubDir, 'fd-run-build');
    writeFileSync(callLog, '');
  });

  afterEach(() => {
    if (savedBuildHelper === undefined) delete process.env.FD_BUILD_HELPER;
    else process.env.FD_BUILD_HELPER = savedBuildHelper;
    delete process.env.FD_STUB_FAIL_USERADD;
  });

  it('runs a same-host project as fd-<project>, not as the panel account', async () => {
    const sha = commitFiles(nodeApp, 'node app on the panel host');
    const name = `f22-${Date.now()}`;
    const ctx = setup('node', name, { runUser: null });

    await deploy(ctx, sha);

    const unit = readFileSync(join(base, 'units', `fd-${name}.service`), 'utf8');
    expect(unit).toContain(`User=fd-${name}`);
    // Регрессия в одну строку: именно это стояло в юните на стенде.
    expect(unit).not.toContain('User=frostdeploy');

    // Смены `User=` мало — сайту надо отдать дерево, `shared/` и слот кэша
    // зависимостей, иначе повторится отказ Les-Mubles 13.08.2026 (рантайм не
    // читает собственные зависимости). Это делает существующий `--grant`,
    // и он обязан быть вызван на ЭТОМ деплое, а не когда-нибудь.
    const calls = readFileSync(callLog, 'utf8');
    expect(calls).toContain(
      `fd-create-user --grant fd-${name} ${ctx.baseDir} ${ctx.baseDir}/shared`,
    );

    // Колонка пишется в БД: на ней висит удаление учётки при удалении проекта
    // (removeProjectUser), и без неё панель гадала бы заново каждый деплой.
    const proj = ctx.db.select().from(projects).where(eq(projects.id, ctx.projectId)).get();
    expect(proj?.unixUser).toBe(`fd-${name}`);
  }, 30_000);

  it('fails closed when the dedicated user cannot be provisioned', async () => {
    process.env.FD_STUB_FAIL_USERADD = '1';
    const sha = commitFiles(nodeApp, 'node app, useradd broken');
    const name = `f22fail-${Date.now()}`;
    const ctx = setup('node', name, { runUser: null });

    await expect(deploy(ctx, sha)).rejects.toThrow();

    expect(existsSync(join(base, 'units', `fd-${name}.service`))).toBe(false);
    expect(
      ctx.db.select().from(projects).where(eq(projects.id, ctx.projectId)).get()?.unixUser,
    ).toBeNull();
  }, 30_000);

  it('rejects an explicit run_user that is not the project identity', async () => {
    const sha = commitFiles(nodeApp, 'node app with an explicit run user');
    const name = `f22run-${Date.now()}`;
    const ctx = setup('node', name, { runUser: 'deploy' });

    await expect(deploy(ctx, sha)).rejects.toThrow(/runUser=deploy.*обязан работать/);
    expect(existsSync(join(base, 'units', `fd-${name}.service`))).toBe(false);
    expect(
      ctx.db.select().from(projects).where(eq(projects.id, ctx.projectId)).get()?.unixUser,
    ).toBeNull();
  }, 30_000);
});

/**
 * Миграции БД в LEGACY-ветке — проект БЕЗ `services[]`, команда объявлена
 * top-level полем `run.migrate` (дизайн:
 * docs/superpowers/specs/2026-09-02-db-migrations-design.md).
 *
 * Устаревшая ветка активирует релиз в ДВУХ разных местах: статика — отдельным
 * шагом `activate`, процесс — внутри шага `restart`. Миграция обязана пройти
 * раньше обеих, поэтому вызов стоит до развилки, сразу после точки невозврата.
 * Мультисервисную ветку пасут тесты в deploy-multiservice.e2e.test.ts —
 * здесь проверяется ровно то, что у legacy своя, отдельная точка вызова.
 */
describe('deploy pipeline E2E (миграции БД, legacy-ветка)', () => {
  afterEach(() => {
    // Отменяющий тест ниже оставляет деплой в реестре только до собственного
    // finally, но реестр — модульный синглтон: чистим его, как это делает
    // describe про отмену.
    _clearRegistry();
  });

  /** Устаревший формат: одиночный воркер на ноде, миграция — top-level. */
  function legacyConfig(migrate: string | null): string {
    return JSON.stringify({
      build: { command: null, install: 'none' },
      run: { command: 'node bot.js', ...(migrate ? { migrate } : {}) },
      runtime: 'node',
      role: 'worker',
    });
  }

  /**
   * Команда миграции, которая пишет ПРОТОКОЛ о самой себе: рабочий каталог,
   * увиденный `DATABASE_URL` и то, куда в этот момент показывает симлинк
   * `current`. Последнее — главное: оно доказывает, что миграция прошла ДО
   * активации, а не после неё.
   *
   * Путь едет ВНУТРЬ `node -e "…"`, поэтому JS-строка берётся в ОДИНАРНЫЕ
   * кавычки: двойные закрыли бы аргумент шелла посередине. Путь из mkdtemp
   * кавычек не содержит.
   */
  function migrateProbe(baseDir: string): string {
    const current = join(baseDir, 'current');
    return (
      `node -e "const fs=require('fs');const c='${current}';` +
      `fs.writeFileSync(process.env.MIGRATE_MARKER,JSON.stringify({` +
      `cwd:process.cwd(),db:process.env.DATABASE_URL||null,` +
      `current:fs.existsSync(c)?fs.readlinkSync(c):null}))"`
    );
  }

  /** Имена шагов в порядке их старта — по событиям `step`/`running`. */
  function startedSteps(events: TestCtx['events']): string[] {
    return events
      .filter((e) => e.type === 'step' && (e as { status?: string }).status === 'running')
      .map((e) => (e as { step?: string }).step ?? '');
  }

  it('fail-closed: never runs a repository migration as the panel account', async () => {
    const name = `legacy-migrate-no-user-${Date.now()}`;
    // Legacy rows may still explicitly pin the service to the panel account.
    // A missing unixUser alone is no longer sufficient: the pipeline now
    // provisions the dedicated fd-* identity before it reaches migrations.
    const ctx = setup('node', name, { runUser: 'frostdeploy' });
    const marker = join(base, `${name}.marker`);
    const sha = commitFiles(
      {
        'bot.js': 'console.log("bot")',
        'frostdeploy.json': legacyConfig(`touch ${JSON.stringify(marker)}`),
      },
      'migration without a project unix user',
    );

    await expect(deploy(ctx, sha)).rejects.toThrow(/runUser=frostdeploy.*обязан работать/);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(join(ctx.baseDir, 'current'))).toBe(false);
  });

  it('мигрирует в каталоге нового релиза, с рантайм-окружением и ДО активации', async () => {
    const name = `legacy-migrate-${Date.now()}`;
    const ctx = setup('node', name);
    ctx.db
      .update(projects)
      .set({ unixUser: deriveUnixUser(name) })
      .where(eq(projects.id, ctx.projectId))
      .run();
    const marker = join(base, `${name}.json`);
    ctx.deps.getEnvVars = () => [
      { key: 'DATABASE_URL', value: 'postgres://u:p@127.0.0.1:5432/fdb_legacy' },
      { key: 'MIGRATE_MARKER', value: marker },
    ];

    // Релиз 1 миграций ещё не объявляет — он нужен как ПРЕЖНИЙ живой релиз,
    // на который обязан показывать `current` в момент миграции релиза 2.
    const sha1 = commitFiles(
      { 'bot.js': 'console.log("bot")', 'frostdeploy.json': legacyConfig(null) },
      'legacy worker, no migrations yet',
    );

    const savedSettle = process.env.FD_WORKER_SETTLE_MS;
    const savedMigrationHelper = process.env.FD_BUILD_HELPER;
    process.env.FD_BUILD_HELPER = join(stubDir, 'fd-run-build');
    process.env.FD_WORKER_SETTLE_MS = '0';
    try {
      await deploy(ctx, sha1);
      const releaseOne = readlinkSync(join(ctx.baseDir, 'current'));
      // Проект без `run.migrate` шага не видит вовсе — байт-идентичность
      // устаревшей ветки (ограничение §5 дизайна).
      expect(startedSteps(ctx.events)).not.toContain('migrate');
      const beforeSecond = ctx.events.length;

      const sha2 = commitFiles(
        { 'frostdeploy.json': legacyConfig(migrateProbe(ctx.baseDir)) },
        'legacy worker with migrations',
      );
      const deploymentId = await deploy(ctx, sha2);
      expect(
        ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get()?.status,
      ).toBe('success');

      const releaseTwo = readlinkSync(join(ctx.baseDir, 'current'));
      expect(releaseTwo).not.toBe(releaseOne);

      const probe = JSON.parse(readFileSync(marker, 'utf8'));
      // Рантайм-окружение, а не build: `DATABASE_URL` build-окружению не видна
      // вовсе (переменная не под публичным префиксом и не buildExposed).
      expect(probe.db).toBe('postgres://u:p@127.0.0.1:5432/fdb_legacy');
      // Каталог НОВОГО релиза (у legacy без rootDir — сам каталог релиза).
      // Сравниваем РАЗЫМЕНОВАННЫЕ пути: на macOS `/var` — симлинк на
      // `/private/var`, и `process.cwd()` внутри миграции отдаёт уже
      // разыменованный вид.
      expect(probe.cwd).toBe(realpathSync(releaseTwo));
      // И самое важное: в момент миграции живым был ПРЕЖНИЙ релиз.
      expect(probe.current).toBe(releaseOne);

      // Порядок шагов второго деплоя: миграция стоит до `restart`, внутри
      // которого у legacy-процесса и живёт activateRelease.
      const steps = startedSteps(ctx.events.slice(beforeSecond));
      expect(steps).toContain('migrate');
      expect(steps.indexOf('migrate')).toBeLessThan(steps.indexOf('restart'));

      const log = deployLog(ctx, deploymentId);
      expect(log).toContain('Миграции применены');
    } finally {
      if (savedSettle === undefined) delete process.env.FD_WORKER_SETTLE_MS;
      else process.env.FD_WORKER_SETTLE_MS = savedSettle;
      if (savedMigrationHelper === undefined) delete process.env.FD_BUILD_HELPER;
      else process.env.FD_BUILD_HELPER = savedMigrationHelper;
    }
  }, 120_000);

  // Точка невозврата, строка 3: миграция. Шаг стоит ПОСЛЕ pointOfNoReturn(),
  // значит отмена, пришедшая ровно в этот момент, обязана быть отклонена —
  // убитый на полпути мигратор оставляет урон, которого откат релиза не лечит
  // (решение владельца, §3.5 дизайна).
  //
  // Момент ловится не по событию шага и не по таймеру: сама миграция печатает
  // маркер и ВСТАЁТ, пока тест не разрешит ей продолжить. Событие `migrate`
  // приходит до запуска команды (его эмитит обёртка `step`), а таймер — гонка;
  // здесь же отмена гарантированно приходит, пока команда РАБОТАЕТ.
  it('отклоняет отмену, запрошенную во время миграции, и доводит деплой до успеха', async () => {
    const name = `legacy-migrate-cancel-${Date.now()}`;
    const ctx = setup('node', name);
    ctx.db
      .update(projects)
      .set({ unixUser: deriveUnixUser(name) })
      .where(eq(projects.id, ctx.projectId))
      .run();
    const go = join(base, `${name}.go`);
    rmSync(go, { force: true });
    // Верхняя граница ожидания (30с) есть у самой команды: регресс обязан
    // выглядеть как красный тест, а не как повисший прогон.
    const holdingMigration =
      `echo MIGRATION_RUNNING; ` +
      `for _ in $(seq 1 600); do [ -f '${go}' ] && break; sleep 0.05; done`;

    const sha = commitFiles(
      {
        'bot.js': 'console.log("bot")',
        'frostdeploy.json': legacyConfig(holdingMigration),
      },
      'legacy worker whose migration waits for the test',
    );

    const savedSettle = process.env.FD_WORKER_SETTLE_MS;
    const savedMigrationHelper = process.env.FD_BUILD_HELPER;
    process.env.FD_BUILD_HELPER = join(stubDir, 'fd-run-build');
    process.env.FD_WORKER_SETTLE_MS = '0';
    try {
      const { deploymentId, done } = startDeploy(ctx, sha);
      await waitForLog(ctx, deploymentId, 'MIGRATION_RUNNING', 20_000);

      // Реестр деплой ещё держит (unregisterDeploy будет только в finally
      // пайплайна) — значит false ниже означает именно «поздно», а не «такого
      // деплоя тут нет».
      expect(isRegistered(deploymentId)).toBe(true);
      const cancelAccepted = requestCancel(deploymentId);
      // Отпускаем миграцию ДО проверки: упавший expect иначе оставил бы
      // команду висеть все 30 секунд её собственного бюджета.
      writeFileSync(go, '');
      expect(cancelAccepted).toBe(false);

      await expect(done).resolves.toBeUndefined();

      const dep = ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get();
      expect(dep?.status).toBe('success');
      const log = deployLog(ctx, deploymentId);
      expect(log).toContain('Миграции применены');
      expect(log).not.toContain('Деплой отменён');
      // Ни одна команда не была оборвана сигналом: после точки невозврата
      // `signal` в шаг не передаётся вовсе.
      expect(log).not.toContain('Command aborted');

      const proj = ctx.db.select().from(projects).where(eq(projects.id, ctx.projectId)).get();
      expect(proj?.status).toBe('active');
      expect(proj?.currentSha).toBe(sha);
      expect(existsSync(join(ctx.baseDir, 'current'))).toBe(true);
    } finally {
      writeFileSync(go, '');
      if (savedSettle === undefined) delete process.env.FD_WORKER_SETTLE_MS;
      else process.env.FD_WORKER_SETTLE_MS = savedSettle;
      if (savedMigrationHelper === undefined) delete process.env.FD_BUILD_HELPER;
      else process.env.FD_BUILD_HELPER = savedMigrationHelper;
    }
  }, 60_000);
});

/**
 * Съёмка превью после деплоя (§3.12, автоматика по решению владельца
 * 2026-09-04).
 *
 * Кадр обязан становиться свежим сразу после выкатки — но ровно при одном
 * условии: деплой УДАЛСЯ. Упавший деплой живой сайт не меняет вообще (релиз
 * атомарный, симлинк не переключается — инвариант 1 карты пайплайна), и
 * съёмка после него сняла бы прежний сайт, потратив на это запуск браузера с
 * чужим JavaScript.
 *
 * Тесты написаны на ОТКАЗ: «хук позвался» стоит мало, «хук НЕ позвался после
 * падения» и «съёмка не видна в логе деплоя» — вот цена этого блока.
 */
describe('deploy pipeline E2E (съёмка превью после деплоя, §3.12)', () => {
  let ctx: TestCtx;

  const OK_BUILD = 'mkdir -p dist && cp index.src.txt dist/index.html';

  beforeEach(() => {
    screenshotHookCalls.length = 0;
    ctx = setup('static', `shot-${Date.now()}`);
  });

  it('успешный деплой зовёт хук съёмки РОВНО ОДИН раз, со своим проектом', async () => {
    const sha = commitFiles(
      {
        'index.src.txt': 'hello',
        'frostdeploy.json': JSON.stringify({
          kind: 'static',
          build: { command: OK_BUILD, output: 'dist', install: 'none' },
        }),
      },
      'static ok',
    );
    const deploymentId = await deploy(ctx, sha);

    const dep = ctx.db.select().from(deployments).where(eq(deployments.id, deploymentId)).get();
    expect(dep?.status).toBe('success');
    expect(screenshotHookCalls).toEqual([ctx.projectId]);
  }, 60_000);

  it('УПАВШИЙ деплой хук не зовёт — снимать нечего, сайт не менялся', async () => {
    const sha = commitFiles(
      {
        'index.src.txt': 'hello',
        'frostdeploy.json': JSON.stringify({
          kind: 'static',
          // Сборка падает — деплой не доходит ни до активации, ни до `complete`.
          build: { command: 'echo boom >&2; exit 7', output: 'dist', install: 'none' },
        }),
      },
      'static broken build',
    );

    await expect(deploy(ctx, sha)).rejects.toThrow();

    const dep = ctx.db.select().from(deployments).all().at(-1);
    expect(dep?.status).toBe('failed');
    expect(screenshotHookCalls).toEqual([]);
  }, 60_000);

  it('съёмка не оставляет следа ни в логе деплоя, ни в шине', async () => {
    // Съёмка — best-effort и посторонний канал: ни строки в `deployment_logs`,
    // ни события в SSE. Иначе провал чужого сайта выглядел бы провалом деплоя,
    // а legacy-ветка потеряла бы байт-идентичность (инвариант 7).
    const sha = commitFiles(
      {
        'index.src.txt': 'hello',
        'frostdeploy.json': JSON.stringify({
          kind: 'static',
          build: { command: OK_BUILD, output: 'dist', install: 'none' },
        }),
      },
      'static ok 2',
    );
    const deploymentId = await deploy(ctx, sha);

    const log = deployLog(ctx, deploymentId);
    expect(log).not.toMatch(/превью|screenshot|скриншот/i);
    expect(ctx.events.some((e) => /превью|screenshot/i.test(JSON.stringify(e)))).toBe(false);
    // Последнее событие шины — терминальное `complete`, а не что-то из съёмки.
    expect(ctx.events.at(-1)?.type).toBe('complete');
  }, 60_000);
});
