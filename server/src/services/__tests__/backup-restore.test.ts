import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import * as schema from '@fd/db';
import { projects, restoreRuns, servers } from '@fd/db';
import type { DbClient } from '@fd/db';
import type { Executor, ExecOpts, ExecResult } from '../../lib/executor/types.js';
import {
  AGENT_STATE_DIR,
  CALLER_HOME_CMD,
  RESTORE_APPLY_HELPER,
  assertValidTarget,
  buildIncludeArgs,
  liveIncludePath,
  overlayStagedDbs,
  parseResticLsJson,
  planFromListing,
  getActiveRestoreStage,
  runRestore,
  runRestoreDryRun,
  sweepOrphanedRestoreScratch,
  targetSitesRoot,
  type RestoreTarget,
} from '../backup-restore.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
const HELPER_SRC = resolve(import.meta.dirname, '../../../../scripts/fd-restore-apply');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

const SITES_ROOT = '/srv/frostdeploy';

function target(overrides: Partial<RestoreTarget> = {}): RestoreTarget {
  return {
    sourceServerId: 'src-1',
    targetServerId: 'tgt-1',
    projectSlug: 'les-mubles',
    snapshotId: 'abc123',
    ...overrides,
  };
}

describe('assertValidTarget', () => {
  it('accepts a normal target and a nested subpath', () => {
    expect(() => assertValidTarget(target())).not.toThrow();
    expect(() => assertValidTarget(target({ subpath: 'data/site.db' }))).not.toThrow();
  });

  it.each([
    ['bad slug', target({ projectSlug: '../etc' })],
    ['absolute subpath', target({ subpath: '/etc' })],
    ['dotdot subpath', target({ subpath: 'data/../../x' })],
    ['empty subpath', target({ subpath: '' })],
    ['newline subpath', target({ subpath: 'a\nb' })],
    ['weird snapshot id', target({ snapshotId: 'x; rm -rf /' })],
    ['flag-smuggling snapshot id', target({ snapshotId: '--target' })],
    ['single-dash snapshot id', target({ snapshotId: '-r' })],
  ])('rejects %s', (_label, bad) => {
    expect(() => assertValidTarget(bad)).toThrow();
  });
});

describe('buildIncludeArgs / liveIncludePath', () => {
  it('covers the live subtree and the staged db copies', () => {
    expect(liveIncludePath(SITES_ROOT, target())).toBe('/srv/frostdeploy/les-mubles/shared');
    expect(buildIncludeArgs(SITES_ROOT, target())).toEqual([
      '--include',
      '/srv/frostdeploy/les-mubles/shared',
      '--include',
      `${AGENT_STATE_DIR}/staging/*/db/les-mubles/shared`,
    ]);
  });

  it('narrows both includes with a subpath', () => {
    const args = buildIncludeArgs(SITES_ROOT, target({ subpath: 'data' }));
    expect(args).toEqual([
      '--include',
      '/srv/frostdeploy/les-mubles/shared/data',
      '--include',
      `${AGENT_STATE_DIR}/staging/*/db/les-mubles/shared/data`,
    ]);
  });
});

describe('parseResticLsJson', () => {
  it('keeps file entries, tolerates the snapshot header and noise', () => {
    const stdout = [
      '{"time":"2026-08-16T02:30:00Z","short_id":"abc","struct_type":"snapshot"}',
      '{"name":"site.db","type":"file","path":"/srv/frostdeploy/p/shared/data/site.db","size":42}',
      'not json at all',
      '{"name":"data","type":"dir","path":"/srv/frostdeploy/p/shared/data"}',
    ].join('\n');
    // The snapshot-header line has no path/type and is dropped; the file and
    // dir node lines survive.
    const entries = parseResticLsJson(stdout);
    expect(entries).toHaveLength(2);
    expect(entries.filter((e) => e.type === 'file')).toHaveLength(1);
  });
});

describe('planFromListing', () => {
  const t = target();
  const live = (rel: string, size: number) => ({
    path: `/srv/frostdeploy/les-mubles/shared/${rel}`,
    type: 'file',
    size,
  });
  const staged = (rel: string, size: number) => ({
    path: `${AGENT_STATE_DIR}/staging/sites.Xq2/db/les-mubles/shared/${rel}`,
    type: 'file',
    size,
  });

  it('counts created vs overwritten against the existing set', () => {
    const plan = planFromListing(
      [live('data/a.txt', 10), live('data/b.txt', 20)],
      new Set(['data/a.txt']),
      SITES_ROOT,
      t,
    );
    expect(plan.files).toBe(2);
    expect(plan.bytes).toBe(30);
    expect(plan.overwritten).toBe(1);
    expect(plan.created).toBe(1);
    expect(plan.examples).toEqual(['data/a.txt', 'data/b.txt']);
  });

  it('a staged db wins over the live file at the same path (no double count)', () => {
    const plan = planFromListing(
      [live('data/site.db', 999), staged('data/site.db', 42)],
      new Set(),
      SITES_ROOT,
      t,
    );
    expect(plan.files).toBe(1);
    expect(plan.bytes).toBe(42);
  });

  it('subpath narrows the plan', () => {
    const plan = planFromListing(
      [live('data/a.db', 1), live('env/web.env', 2)],
      new Set(),
      SITES_ROOT,
      target({ subpath: 'data' }),
    );
    expect(plan.files).toBe(1);
    expect(plan.examples).toEqual(['data/a.db']);
  });

  it('ignores other projects entirely', () => {
    const plan = planFromListing(
      [
        { path: '/srv/frostdeploy/other/shared/data/x.db', type: 'file', size: 5 },
        { path: `${AGENT_STATE_DIR}/staging/s.1/db/other/shared/y.db`, type: 'file', size: 5 },
      ],
      new Set(),
      SITES_ROOT,
      t,
    );
    expect(plan.files).toBe(0);
  });

  /**
   * §6.17: план фильтровал `type !== 'file'` и молчал о симлинках, а хелпер
   * на них ОТКАЗЫВАЕТ целиком — «staged tree contains a symlink or special
   * file — refusing entirely». То есть план обещал успех ровно там, где
   * восстановление откажется, и причину владелец узнавал из провалившегося
   * прогона.
   */
  describe('симлинки видно в плане', () => {
    const link = (rel: string) => ({
      path: `/srv/frostdeploy/les-mubles/shared/${rel}`,
      type: 'symlink',
      size: 0,
    });

    it('перечисляет их отдельно и не считает файлами', () => {
      const plan = planFromListing(
        [live('data/site.db', 10), link('data/uploads'), link('cache')],
        new Set(),
        SITES_ROOT,
        t,
      );
      expect(plan.files).toBe(1);
      expect(plan.symlinkCount).toBe(2);
      expect(plan.symlinks).toEqual(['cache', 'data/uploads']);
    });

    it('подчиняется подпути — симлинк вне него не пугает зря', () => {
      const plan = planFromListing(
        [live('data/site.db', 1), link('uploads/x')],
        new Set(),
        SITES_ROOT,
        target({ subpath: 'data' }),
      );
      expect(plan.symlinkCount).toBe(0);
      expect(plan.symlinks).toEqual([]);
    });

    it('не задваивает симлинк, попавший и в живое дерево, и в staged-копию', () => {
      const plan = planFromListing(
        [
          link('data/uploads'),
          {
            path: `${AGENT_STATE_DIR}/staging/sites.Xq2/db/les-mubles/shared/data/uploads`,
            type: 'symlink',
            size: 0,
          },
        ],
        new Set(),
        SITES_ROOT,
        t,
      );
      expect(plan.symlinkCount).toBe(1);
    });

    it('примеров не больше десяти, счётчик честный', () => {
      const entries = Array.from({ length: 13 }, (_, i) => link(`l${i + 10}`));
      const plan = planFromListing(entries, new Set(), SITES_ROOT, t);
      expect(plan.symlinks).toHaveLength(10);
      expect(plan.symlinkCount).toBe(13);
    });
  });

  /**
   * §6.17: восстановление всего `shared/` тихо откатывает `shared/env/*.env` —
   * секреты в снимке СТАРЫЕ. План отдавал плоский список первых десяти путей,
   * где env-файл терялся среди картинок; при десятке файлов до него просто не
   * доходило. Env-файлы выделены отдельным полем, а не примером в общей куче.
   */
  describe('env-файлы выделены отдельно', () => {
    it('ловит shared/env/*.env и вложенный .env, не трогая обычные файлы', () => {
      const plan = planFromListing(
        [
          live('env/web.env', 1),
          live('env/worker.env', 2),
          live('data/site.db', 3),
          live('uploads/.env', 4),
          live('uploads/photo.env.jpg', 5),
        ],
        new Set(),
        SITES_ROOT,
        t,
      );
      expect(plan.files).toBe(5);
      expect(plan.envFiles).toEqual(['env/web.env', 'env/worker.env', 'uploads/.env']);
      expect(plan.envFileCount).toBe(3);
    });

    it('пустой список, когда env-файлов в плане нет', () => {
      const plan = planFromListing([live('data/a.txt', 1)], new Set(), SITES_ROOT, t);
      expect(plan.envFiles).toEqual([]);
      expect(plan.envFileCount).toBe(0);
    });

    it('примеров не больше десяти, а счётчик честный', () => {
      const entries = Array.from({ length: 14 }, (_, i) => live(`env/s${i + 10}.env`, 1));
      const plan = planFromListing(entries, new Set(), SITES_ROOT, t);
      expect(plan.envFiles).toHaveLength(10);
      expect(plan.envFileCount).toBe(14);
    });

    it('staged-копия env-файла не задваивает его в списке', () => {
      const plan = planFromListing(
        [live('env/web.env', 1), staged('env/web.env', 2)],
        new Set(),
        SITES_ROOT,
        t,
      );
      expect(plan.envFiles).toEqual(['env/web.env']);
      expect(plan.envFileCount).toBe(1);
    });
  });
});

/**
 * §6.17 / BKP-F21. Правду о корне проектов знали ТРИ места и расходились:
 * панель считала его из СВОЕГО `FD_BASE_DIR || /srv/frostdeploy` (окружение
 * панели, а восстановление идёт на ЦЕЛЬ), хелпер — из первой строки base-dirs,
 * а `projects.base_dir` — единственная строка, знающая, где проект реально
 * лежит, — не читалась вовсе. На хосте с нестандартным корнем панель строила
 * `--include` не по тому пути, и restore кончался `nothing_matched`.
 */
describe('targetSitesRoot — корень берётся у ЦЕЛЕВОГО проекта', () => {
  let db: DbClient;
  const deps = () => ({ db, resolvePrivateKey: async () => 'unused' });

  beforeEach(() => {
    db = makeDb();
    db.insert(servers).values({ id: 'src-1', name: 'src', host: '203.0.113.1' }).run();
    db.insert(servers).values({ id: 'tgt-1', name: 'tgt', host: '203.0.113.2' }).run();
    db.insert(servers).values({ id: 'tgt-2', name: 'tgt2', host: '203.0.113.3' }).run();
  });

  function seedProject(serverId: string, name: string, baseDir: string): void {
    db.insert(projects)
      .values({
        name,
        serverId,
        repoUrl: 'https://github.com/test/repo',
        branch: 'main',
        baseDir,
        kind: 'static',
        serviceName: `fd-${name}`,
        domain: `${name}.example.com`,
      })
      .run();
  }

  it('читает projects.base_dir цели, а не окружение панели', () => {
    seedProject('tgt-1', 'les-mubles', '/opt/sites/les-mubles');
    expect(targetSitesRoot(deps(), target())).toBe('/opt/sites');
  });

  it('различает серверы: строка ДРУГОГО сервера с тем же именем не годится', () => {
    seedProject('tgt-2', 'les-mubles', '/opt/elsewhere/les-mubles');
    // Для tgt-1 строки нет → платформенный дефолт, а не чужой корень.
    expect(targetSitesRoot(deps(), target())).toBe('/srv/frostdeploy');
    expect(targetSitesRoot(deps(), target({ targetServerId: 'tgt-2' }))).toBe('/opt/elsewhere');
  });

  it('падает на платформенный дефолт, когда строки проекта у панели нет', () => {
    expect(targetSitesRoot(deps(), target())).toBe('/srv/frostdeploy');
  });

  it('явный sitesRoot в deps остаётся сильнее всего (стенды и тесты)', () => {
    seedProject('tgt-1', 'les-mubles', '/opt/sites/les-mubles');
    expect(targetSitesRoot({ ...deps(), sitesRoot: '/tmp/sandbox/sites' }, target())).toBe(
      '/tmp/sandbox/sites',
    );
  });
});

describe('overlayStagedDbs', () => {
  let scratch: string;
  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), 'fd-restore-overlay-'));
  });
  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  function put(rel: string, content: string): void {
    const abs = join(scratch, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content);
  }

  it('staged db replaces the live file; untouched live files remain', () => {
    put('srv/frostdeploy/les-mubles/shared/data/site.db', 'LIVE-STALE');
    put('srv/frostdeploy/les-mubles/shared/env/web.env', 'PORT=1');
    put('var/lib/frostdeploy-backup/staging/sites.Xq2/db/les-mubles/shared/data/site.db', 'STAGED');
    put('var/lib/frostdeploy-backup/staging/sites.Xq2/manifest.json', '{}');

    const shared = overlayStagedDbs(scratch, SITES_ROOT, 'les-mubles');
    expect(shared).not.toBeNull();
    expect(readFileSync(join(shared!, 'data', 'site.db'), 'utf8')).toBe('STAGED');
    expect(readFileSync(join(shared!, 'env', 'web.env'), 'utf8')).toBe('PORT=1');
    expect(existsSync(join(shared!, 'manifest.json'))).toBe(false);
  });

  it('returns null when the snapshot held nothing for this project', () => {
    put('srv/frostdeploy/other/shared/data/x.db', 'X');
    expect(overlayStagedDbs(scratch, SITES_ROOT, 'les-mubles')).toBeNull();
  });

  it('staged-only databases materialize even with no live files restored', () => {
    put('var/lib/frostdeploy-backup/staging/sites.A1/db/les-mubles/shared/data/site.db', 'ONLY');
    const shared = overlayStagedDbs(scratch, SITES_ROOT, 'les-mubles');
    expect(readFileSync(join(shared!, 'data', 'site.db'), 'utf8')).toBe('ONLY');
  });
});

describe('sweepOrphanedRestoreScratch', () => {
  it('removes restore-* only, leaves drill-* and strangers alone', () => {
    const root = mkdtempSync(join(tmpdir(), 'fd-restore-sweep-'));
    mkdirSync(join(root, 'restore-old1'));
    mkdirSync(join(root, 'drill-live'));
    mkdirSync(join(root, 'stranger'));
    sweepOrphanedRestoreScratch(root);
    expect(existsSync(join(root, 'restore-old1'))).toBe(false);
    expect(existsSync(join(root, 'drill-live'))).toBe(true);
    expect(existsSync(join(root, 'stranger'))).toBe(true);
    rmSync(root, { recursive: true, force: true });
  });
});

// ── runRestore integration (fake restic, real helper in its sandbox) ───────

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

/** Executes shell/argv locally with HOME pointed at the sandbox; routes
 *  `sudo fd-restore-apply` through the real helper in sandbox mode. */
class FakeTargetExecutor implements Executor {
  readonly target = 'fake-target';
  constructor(private readonly sandbox: string) {}

  async exec(cmd: string, args: string[], _opts?: ExecOpts): Promise<ExecResult> {
    if (cmd === 'sudo' && args[0] === RESTORE_APPLY_HELPER) {
      const r = spawnSync('bash', [HELPER_SRC, ...args.slice(1)], {
        encoding: 'utf8',
        env: { ...process.env, FD_RESTORE_SANDBOX: this.sandbox },
      });
      return { exitCode: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
    }
    const r = spawnSync(cmd, args, {
      encoding: 'utf8',
      env: { ...process.env, HOME: this.sandbox },
    });
    return { exitCode: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
  }

  async execShell(script: string, _opts?: ExecOpts): Promise<ExecResult> {
    // ─── Дом вызывающего: перехватываем РОВНО запрос к passwd (BKP-F15) ─────
    //
    // Хелпер пускает staged-дерево только из `~<SUDO_USER>/.fd-restore`, где
    // дом взят из passwd — источника, которым вызывающий не управляет. Панель
    // же спрашивала `$HOME`, и на хосте панели они расходятся (юнит ставит
    // HOME=/var/lib/frostdeploy, в passwd — /opt/frostdeploy): дерево уезжало
    // не туда, хелпер отказывал, восстановление не работало ни разу.
    //
    // Прежний стенд эту рассогласованность СКРЫВАЛ: он подсовывал HOME=песочница,
    // и обе стороны сходились по построению. Теперь перехват привязан к точной
    // строке CALLER_HOME_CMD. Если панель снова начнёт спрашивать `$HOME`,
    // перехват не сработает, запрос уйдёт в настоящий шелл, вернётся домашний
    // каталог разработчика — и тест упадёт на отказе хелпера, как упало бы на
    // живом хосте.
    if (script === CALLER_HOME_CMD) {
      return { exitCode: 0, stdout: this.sandbox, stderr: '' };
    }
    const r = spawnSync('bash', ['-c', script], {
      encoding: 'utf8',
      env: { ...process.env, HOME: this.sandbox },
    });
    if ((r.status ?? 1) !== 0 && !_opts?.allowNonZero) {
      throw new Error(`shell failed (${r.status}): ${r.stderr}`);
    }
    return { exitCode: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
  }

  async writeFile(): Promise<void> {
    throw new Error('not used');
  }
  async readFile(): Promise<string> {
    throw new Error('not used');
  }
  async fileExists(): Promise<boolean> {
    return false;
  }
}

/** Panel-side executor whose `restic restore` materializes fixture files. */
class FakeResticExecutor implements Executor {
  readonly target = 'fake-restic';
  constructor(private readonly fixture: (scratchTarget: string) => void) {}

  async exec(_cmd: string, args: string[], _opts?: ExecOpts): Promise<ExecResult> {
    if (args[0] === 'snapshots') {
      // Страж слоя (resolveSitesSnapshot) резолвит снимок до работы; фейк
      // отвечает как настоящий restic — снимком слоя sites с тегами агента.
      return {
        exitCode: 0,
        stdout: JSON.stringify([
          {
            id: 'abc123',
            short_id: 'abc123',
            time: '2026-08-17T00:00:00Z',
            tags: ['fd', 'instance:sites'],
          },
        ]),
        stderr: '',
      };
    }
    if (args[0] === 'restore') {
      const targetIdx = args.indexOf('--target');
      this.fixture(args[targetIdx + 1]!);
      return { exitCode: 0, stdout: '', stderr: '' };
    }
    return { exitCode: 0, stdout: '', stderr: '' };
  }
  async execShell(): Promise<ExecResult> {
    return { exitCode: 0, stdout: '', stderr: '' };
  }
  async writeFile(): Promise<void> {}
  async readFile(): Promise<string> {
    return '';
  }
  async fileExists(): Promise<boolean> {
    return false;
  }
}

function makeValidSqlite(path: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  const conn = new Database(path);
  conn.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO t (v) VALUES ('x');");
  conn.close();
}

describe('runRestore — integration with the real helper in sandbox mode', () => {
  let db: DbClient;
  let sandbox: string;
  let scratchRoot: string;
  let prevScratchEnv: string | undefined;

  beforeEach(() => {
    db = makeDb();
    sandbox = mkdtempSync(join(tmpdir(), 'fd-restore-int-'));
    scratchRoot = join(sandbox, 'panel-scratch');
    mkdirSync(scratchRoot, { recursive: true });
    prevScratchEnv = process.env.FD_BACKUP_RESTORE_ROOT;
    process.env.FD_BACKUP_RESTORE_ROOT = scratchRoot;

    db.insert(servers).values({ id: 'src-1', name: 'src', host: '203.0.113.1' }).run();
    db.insert(servers)
      .values({ id: 'tgt-1', name: 'tgt', host: '203.0.113.2', isLocal: true })
      .run();
    // Второй сервер — для проверки, что параллельные восстановления на РАЗНЫЕ
    // серверы ждут слот, а не падают (§6.17).
    db.insert(servers)
      .values({ id: 'tgt-2', name: 'tgt2', host: '203.0.113.3', isLocal: true })
      .run();
    // Live project on the target (the helper requires it to exist).
    mkdirSync(join(sandbox, 'sites', 'les-mubles', 'shared'), { recursive: true });
  });

  afterEach(() => {
    if (prevScratchEnv === undefined) delete process.env.FD_BACKUP_RESTORE_ROOT;
    else process.env.FD_BACKUP_RESTORE_ROOT = prevScratchEnv;
    rmSync(sandbox, { recursive: true, force: true });
  });

  function deps(fixture: (scratch: string) => void) {
    return {
      db,
      resolvePrivateKey: async () => 'unused',
      localExecutor: new FakeResticExecutor(fixture),
      targetExecutorFor: async () => new FakeTargetExecutor(sandbox),
      resticEnvOverride: { RESTIC_REPOSITORY: 'local:/x', RESTIC_PASSWORD: 'p' },
    };
  }

  it('restores files with the staged db winning, records ok=true, cleans up', async () => {
    const result = await runRestore(
      deps((scratch) => {
        const live = join(scratch, 'srv/frostdeploy/les-mubles/shared');
        mkdirSync(join(live, 'env'), { recursive: true });
        writeFileSync(join(live, 'env', 'web.env'), 'PORT=4300');
        makeValidSqlite(
          join(
            scratch,
            'var/lib/frostdeploy-backup/staging/sites.A1/db/les-mubles/shared/data/site.db',
          ),
        );
      }),
      target(),
    );

    expect(result.stageFailed).toBeNull();
    expect(result.ok).toBe(true);
    expect(result.filesRestored).toBe(2);

    const applied = join(sandbox, 'sites', 'les-mubles', 'shared');
    expect(readFileSync(join(applied, 'env', 'web.env'), 'utf8')).toBe('PORT=4300');
    expect(existsSync(join(applied, 'data', 'site.db'))).toBe(true);

    const rows = db.select().from(restoreRuns).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.ok).toBe(true);
    expect(rows[0]!.projectSlug).toBe('les-mubles');

    // Panel scratch and target staging both cleaned.
    expect(readdirSync(scratchRoot)).toEqual([]);
    const stagingRoot = join(sandbox, '.fd-restore');
    if (existsSync(stagingRoot)) expect(readdirSync(stagingRoot)).toEqual([]);
  });

  /**
   * §6.17: хелпер всегда отвечал `created`/`overwritten`, а панель их роняла
   * на пол. Без них расхождение ПЛАНА («создано N, перезаписано 0») с ФАКТОМ
   * постфактум не видно ниоткуда — а именно оно разоблачает
   * непривилегированный подсчёт `existing` в dry-run.
   */
  it('пишет created/overwritten хелпера в restore_runs — и на пустом дереве, и поверх живого', async () => {
    const fixture = (scratch: string) => {
      const live = join(scratch, 'srv/frostdeploy/les-mubles/shared');
      mkdirSync(join(live, 'env'), { recursive: true });
      writeFileSync(join(live, 'env', 'web.env'), 'PORT=4300');
      writeFileSync(join(live, 'note.txt'), 'hello');
    };

    const first = await runRestore(deps(fixture), target());
    expect(first.ok).toBe(true);
    expect(first.filesCreated).toBe(2);
    expect(first.filesOverwritten).toBe(0);
    // Расхождения нет — предупреждение не выдумывается.
    expect(first.details).toBeNull();

    // Второй прогон тем же снимком в то же дерево: те же два файла уже есть.
    const second = await runRestore(deps(fixture), target());
    expect(second.ok).toBe(true);
    expect(second.filesCreated).toBe(0);
    expect(second.filesOverwritten).toBe(2);

    const rows = db.select().from(restoreRuns).all();
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => [r.filesCreated, r.filesOverwritten])).toEqual([
      [2, 0],
      [0, 2],
    ]);
  });

  it('расхождение отгруженного с применённым едет в details успешной строки', async () => {
    // Хелпер подменён: отвечает `ok`, но числами, которых панель не отгружала.
    class LyingTargetExecutor extends FakeTargetExecutor {
      override async exec(cmd: string, args: string[], opts?: ExecOpts): Promise<ExecResult> {
        if (cmd === 'sudo' && args[0] === RESTORE_APPLY_HELPER) {
          return {
            exitCode: 0,
            stdout: '{"ok":true,"files":9,"bytes":10,"created":4,"overwritten":4}\n',
            stderr: '',
          };
        }
        return super.exec(cmd, args, opts);
      }
    }
    const result = await runRestore(
      {
        ...deps((scratch) => {
          const live = join(scratch, 'srv/frostdeploy/les-mubles/shared');
          mkdirSync(live, { recursive: true });
          writeFileSync(join(live, 'note.txt'), 'hello');
        }),
        targetExecutorFor: async () => new LyingTargetExecutor(sandbox),
      },
      target(),
    );

    expect(result.ok).toBe(true);
    expect(result.details).toMatch(/расхождение плана с фактом/);
    // Обе половины сверки: арифметика хелпера и число отгруженных файлов.
    expect(result.details).toMatch(/created=4 \+ overwritten=4 ≠ files=9/);
    expect(result.details).toMatch(/панель отгрузила 1 файл\(ов\), хелпер применил 9/);
    expect(db.select().from(restoreRuns).all()[0]!.details).toBe(result.details);
  });

  /**
   * §6.10: до этого восстановление перезаписывало живые данные, а отменить
   * его было нечем — единственной страховкой оставался ночной снимок, то есть
   * до суток работы сайта.
   */
  describe('снимок перед перезаписью (§6.10)', () => {
    const fixture = (scratch: string) => {
      const live = join(scratch, 'srv/frostdeploy/les-mubles/shared');
      mkdirSync(live, { recursive: true });
      writeFileSync(join(live, 'note.txt'), 'hello');
    };

    it('снимается ДО применения и на ЦЕЛЕВОМ сервере', async () => {
      const calls: [string, string | null][] = [];
      let stageAtSnapshot: string | null = null;
      let appliedBefore = false;

      class WatchingTarget extends FakeTargetExecutor {
        override async exec(cmd: string, args: string[], opts?: ExecOpts): Promise<ExecResult> {
          if (
            cmd === 'sudo' &&
            args[0] === RESTORE_APPLY_HELPER &&
            !args.includes('--list-existing')
          ) {
            appliedBefore = true;
          }
          return super.exec(cmd, args, opts);
        }
      }

      const result = await runRestore(
        {
          ...deps(fixture),
          targetExecutorFor: async () => new WatchingTarget(sandbox),
          preRestoreSnapshot: async (serverId, projectId) => {
            calls.push([serverId, projectId]);
            stageAtSnapshot = getActiveRestoreStage();
            // Ключевое: применения к этому моменту ещё НЕ было.
            expect(appliedBefore).toBe(false);
          },
        },
        target(),
      );

      expect(result.ok).toBe(true);
      expect(calls).toEqual([['tgt-1', null]]);
      expect(stageAtSnapshot).toBe('pre_restore_snapshot');
    });

    it('провал снимка НЕ отменяет восстановление, но уезжает в details', async () => {
      const result = await runRestore(
        {
          ...deps(fixture),
          preRestoreSnapshot: async () => {
            throw new Error('ssh unreachable');
          },
        },
        target(),
      );

      // Восстановление запрашивают явно и обычно когда уже сломалось: «нельзя
      // восстановиться, потому что не снялся бэкап» — отказ в худшую минуту.
      expect(result.ok).toBe(true);
      expect(result.details).toMatch(/снимок перед перезаписью не снялся: ssh unreachable/);
      expect(db.select().from(restoreRuns).all()[0]!.details).toBe(result.details);
    });

    it('не снимается вовсе, когда восстановление не дошло до записи', async () => {
      let called = false;
      const result = await runRestore(
        {
          ...deps(() => {}), // снимок пуст → nothing_matched
          preRestoreSnapshot: async () => {
            called = true;
          },
        },
        target(),
      );
      expect(result.ok).toBe(false);
      expect(called).toBe(false);
    });
  });

  it('a corrupt staged database stops the restore before anything ships', async () => {
    const result = await runRestore(
      deps((scratch) => {
        const staged = join(
          scratch,
          'var/lib/frostdeploy-backup/staging/sites.A1/db/les-mubles/shared/data/site.db',
        );
        mkdirSync(join(staged, '..'), { recursive: true });
        writeFileSync(staged, 'SQLite format 3  but truncated garbage');
      }),
      target(),
    );

    expect(result.ok).toBe(false);
    expect(result.stageFailed).toBe('sqlite_validate');

    // Nothing landed on the target.
    expect(existsSync(join(sandbox, 'sites', 'les-mubles', 'shared', 'data'))).toBe(false);

    const rows = db.select().from(restoreRuns).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.ok).toBe(false);
    expect(rows[0]!.stageFailed).toBe('sqlite_validate');
  });

  /**
   * §6.17: очередь сериализует джобы ПО СЕРВЕРУ, а слот здесь один на ПРОЦЕСС.
   * Два восстановления на РАЗНЫЕ серверы очередь честно забирает
   * одновременно — и второе падало failed-джобой с красной строкой в истории,
   * хотя владелец не сделал ничего неправильного. Теперь оно ждёт слот.
   */
  describe('второе восстановление ждёт слот, а не падает (§6.17)', () => {
    it('дожидается освобождения и отрабатывает как обычное', async () => {
      const fixture = (scratch: string) => {
        const live = join(scratch, 'srv/frostdeploy/les-mubles/shared');
        mkdirSync(live, { recursive: true });
        writeFileSync(join(live, 'note.txt'), 'hello');
      };

      // Первое восстановление держим на стадии apply, пока не отпустим.
      let releaseFirst!: () => void;
      const firstHeld = new Promise<void>((r) => {
        releaseFirst = r;
      });
      class SlowTargetExecutor extends FakeTargetExecutor {
        override async exec(cmd: string, args: string[], opts?: ExecOpts): Promise<ExecResult> {
          if (cmd === 'sudo' && args[0] === RESTORE_APPLY_HELPER) await firstHeld;
          return super.exec(cmd, args, opts);
        }
      }

      const first = runRestore(
        { ...deps(fixture), targetExecutorFor: async () => new SlowTargetExecutor(sandbox) },
        target(),
      );
      // Дать первому дойти до apply.
      await new Promise((r) => setTimeout(r, 20));

      const second = runRestore(
        { ...deps(fixture), slotWaitMs: 10_000 },
        target({ targetServerId: 'tgt-2', projectSlug: 'les-mubles' }),
      );
      // Пока слот занят, второе НЕ завершилось и НЕ записало строку отказа.
      await new Promise((r) => setTimeout(r, 30));
      expect(db.select().from(restoreRuns).all()).toHaveLength(0);

      releaseFirst();
      const [r1, r2] = await Promise.all([first, second]);
      expect(r1.ok).toBe(true);
      expect(r2.ok).toBe(true);
      expect(r2.stageFailed).toBeNull();
      expect(db.select().from(restoreRuns).all()).toHaveLength(2);
    });

    it('сдаётся с внятным отказом, если слот так и не освободился', async () => {
      let releaseFirst!: () => void;
      const firstHeld = new Promise<void>((r) => {
        releaseFirst = r;
      });
      class SlowTargetExecutor extends FakeTargetExecutor {
        override async exec(cmd: string, args: string[], opts?: ExecOpts): Promise<ExecResult> {
          if (cmd === 'sudo' && args[0] === RESTORE_APPLY_HELPER) await firstHeld;
          return super.exec(cmd, args, opts);
        }
      }
      const fixture = (scratch: string) => {
        const live = join(scratch, 'srv/frostdeploy/les-mubles/shared');
        mkdirSync(live, { recursive: true });
        writeFileSync(join(live, 'note.txt'), 'hello');
      };

      const first = runRestore(
        { ...deps(fixture), targetExecutorFor: async () => new SlowTargetExecutor(sandbox) },
        target(),
      );
      await new Promise((r) => setTimeout(r, 20));

      const second = await runRestore(
        { ...deps(fixture), slotWaitMs: 30, sleep: async () => {} },
        target({ targetServerId: 'tgt-2' }),
      );
      expect(second.ok).toBe(false);
      expect(second.stageFailed).toBe('already_in_progress');
      expect(second.details).toMatch(/held the slot/);

      releaseFirst();
      await first;
    });
  });

  it('an empty snapshot match records nothing_matched and never calls the helper', async () => {
    const result = await runRestore(
      deps(() => {}),
      target(),
    );
    expect(result.ok).toBe(false);
    expect(result.stageFailed).toBe('nothing_matched');
  });
});

/**
 * BKP-F28 — dry-run обещал успех там, где настоящий прогон отказывается.
 *
 * Живой прогон 2026-09-02, восстановление на ВТОРОЙ сервер: план показал
 * «файлов 1, создано 1, перезаписано 0» — чистый успех, — а настоящее
 * восстановление через секунду отказалось на стадии apply: «project
 * 'fd-test-astro' does not exist … deploy it first». Причина: план
 * спрашивал цель командой `find … 2>/dev/null || true`, которая не
 * различает «каталога нет» и «каталог пуст». На своём сервере проект есть
 * почти всегда, поэтому расхождение и не всплывало; на чужом — это
 * основной случай, ради которого второй сервер и покупают.
 */
describe('runRestoreDryRun — цель обязана существовать (BKP-F28)', () => {
  let db: DbClient;
  let sandbox: string;

  beforeEach(() => {
    db = makeDb();
    sandbox = mkdtempSync(join(tmpdir(), 'fd-dryrun-'));
    db.insert(servers).values({ id: 'src-1', name: 'src', host: '203.0.113.1' }).run();
    db.insert(servers)
      .values({ id: 'tgt-1', name: 'tgt', host: '203.0.113.2', isLocal: true })
      .run();
  });

  afterEach(() => rmSync(sandbox, { recursive: true, force: true }));

  /** Тот же фейк restic, что у интеграционного набора, плюс ответ на `ls`. */
  class LsExecutor extends FakeResticExecutor {
    constructor(private readonly root: string) {
      super(() => {});
    }
    override async exec(cmd: string, args: string[], opts?: ExecOpts): Promise<ExecResult> {
      if (args[0] === 'ls') {
        // Пути внутри снимка абсолютные и считаются от того же sitesRoot,
        // что и цель, — иначе план отфильтрует их как чужие.
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            struct_type: 'node',
            type: 'file',
            size: 36,
            path: `${this.root}/les-mubles/shared/.env`,
          }),
          stderr: '',
        };
      }
      return super.exec(cmd, args, opts);
    }
  }

  const deps = () => ({
    db,
    resolvePrivateKey: async () => 'unused',
    localExecutor: new LsExecutor(join(sandbox, 'sites')),
    targetExecutorFor: async () => new FakeTargetExecutor(sandbox),
    resticEnvOverride: { RESTIC_REPOSITORY: 'local:/x', RESTIC_PASSWORD: 'p' },
    sitesRoot: join(sandbox, 'sites'),
  });

  it('отказывает теми же словами, что и хелпер, когда проекта на цели нет', async () => {
    // Каталога проекта нет — ровно состояние свежекупленного сервера B.
    await expect(runRestoreDryRun(deps(), target())).rejects.toThrow(
      /project 'les-mubles' does not exist at .*\/sites\/les-mubles — deploy it first/,
    );
  });

  it('строит план, когда проект на цели есть', async () => {
    mkdirSync(join(sandbox, 'sites', 'les-mubles', 'shared'), { recursive: true });

    const plan = await runRestoreDryRun(deps(), target());

    expect(plan.files).toBe(1);
    expect(plan.created).toBe(1);
    expect(plan.overwritten).toBe(0);
  });

  it('пустой shared/ у существующего проекта — это НЕ отсутствие проекта', async () => {
    // Различение, которого не было: обе ситуации давали одинаковый ответ.
    mkdirSync(join(sandbox, 'sites', 'les-mubles', 'shared'), { recursive: true });
    const plan = await runRestoreDryRun(deps(), target());
    expect(plan.created).toBe(1);

    rmSync(join(sandbox, 'sites', 'les-mubles'), { recursive: true, force: true });
    await expect(runRestoreDryRun(deps(), target())).rejects.toThrow(/does not exist/);
  });

  /**
   * §6.17: «что уже лежит на цели» считалось непривилегированным `find`, а на
   * хосте самой панели он не входит внутрь каталогов проекта — невидимый файл
   * попадал в «создано», и план обещал «перезаписано 0» там, где
   * восстановление перезаписывало живое. Правильный ответ — читающий глагол
   * того же root-хелпера; неправильный, но обязательный запасной — прежний
   * find, честно помеченный как оценка снизу.
   */
  describe('источник списка «уже существует» (§6.17)', () => {
    it('спрашивает root-хелпер и НЕ помечает план оценкой', async () => {
      const shared = join(sandbox, 'sites', 'les-mubles', 'shared');
      mkdirSync(shared, { recursive: true });
      writeFileSync(join(shared, '.env'), 'PORT=1');

      const calls: string[][] = [];
      class RecordingTarget extends FakeTargetExecutor {
        override async exec(cmd: string, args: string[], opts?: ExecOpts): Promise<ExecResult> {
          calls.push([cmd, ...args]);
          return super.exec(cmd, args, opts);
        }
      }

      const plan = await runRestoreDryRun(
        { ...deps(), targetExecutorFor: async () => new RecordingTarget(sandbox) },
        target(),
      );

      expect(calls.some((c) => c.includes('--list-existing'))).toBe(true);
      expect(plan.overwritten).toBe(1);
      expect(plan.created).toBe(0);
      expect(plan.overwrittenIsLowerBound).toBe(false);
    });

    it('откатывается на find и помечает план, когда хелпер глагола не знает', async () => {
      const shared = join(sandbox, 'sites', 'les-mubles', 'shared');
      mkdirSync(shared, { recursive: true });
      writeFileSync(join(shared, '.env'), 'PORT=1');

      // Хост с базовой линией старше глагола: хелпер отвергает аргумент.
      class OldHelperTarget extends FakeTargetExecutor {
        override async exec(cmd: string, args: string[], opts?: ExecOpts): Promise<ExecResult> {
          if (args.includes('--list-existing')) {
            return {
              exitCode: 1,
              stdout: '{"ok":false,"error":"unknown argument: --list-existing"}',
              stderr: 'fd-restore-apply: unknown argument: --list-existing',
            };
          }
          return super.exec(cmd, args, opts);
        }
      }

      const plan = await runRestoreDryRun(
        { ...deps(), targetExecutorFor: async () => new OldHelperTarget(sandbox) },
        target(),
      );

      // План всё ещё строится — падать из-за READ-ONLY действия нельзя.
      expect(plan.files).toBe(1);
      // На стенде find видит файл, поэтому счёт совпадает; ценность в флаге.
      expect(plan.overwrittenIsLowerBound).toBe(true);
    });
  });
});
