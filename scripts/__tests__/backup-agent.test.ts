// fd-backup — the backup agent, run by a real shell against a real tmpdir.
//
// Real: bash, sqlite3, flock, the project tree, the staging directory and the
// result JSON. Stubbed: restic (recorded, so the exact argv can be asserted)
// and — only where the platform has none — flock, by a stub with the same
// semantics (see backup-fixtures.ts).
//
// The e2e run against a REAL restic repository lives in
// scripts/__tests__/backup-restic.e2e.test.ts.
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  CAN_LOCK,
  HAS_PYTHON3,
  HAS_SQLITE3,
  ROOT,
  makeProject,
  makeSandbox,
  makeSqliteDb,
  runAgent,
  writeConf,
  writeEnv,
  type Sandbox,
} from './backup-fixtures.js';

let box: Sandbox;

beforeEach(() => {
  box = makeSandbox();
  writeConf(box, 'sites', `SITES_ROOT=${box.srv}\n`);
  writeEnv(box, 'sites', 'RESTIC_REPOSITORY=local:/tmp/does-not-matter-for-the-stub\n');
});

afterEach(() => {
  // The read-only-directory test drops the write bit; restore it or the
  // cleanup fails on a directory it cannot empty.
  spawnSync('chmod', ['-R', 'u+rwX', box.root]);
  rmSync(box.root, { recursive: true, force: true });
});

/**
 * Every restic OPERATION the agent performed. The bare `version` liveness
 * probe is filtered out on purpose: since BKP-F4 the agent verifies that the
 * binary it picked actually runs before trusting it (an executable bit is not
 * proof — the vendored sqlite3 was -x and died on every call under Debian
 * 12's glibc). That probe is not an operation on the repository, and the
 * assertions below are about operations.
 */
const resticCalls = (): string[] =>
  readFileSync(box.resticLog, 'utf8')
    .split('\n')
    .filter(Boolean)
    .filter((line) => line.trim() !== 'version');

const backupCall = (): string => {
  const call = resticCalls().find((l) => l.startsWith('backup '));
  expect(call, 'restic backup was never called').toBeDefined();
  return call as string;
};

const result = (instance = 'sites'): Record<string, unknown> =>
  JSON.parse(readFileSync(join(box.state, `last-${instance}.json`), 'utf8'));

const readdirSafe = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir) : []);
const stagingLeftovers = (): string[] => readdirSafe(join(box.state, 'staging'));

describe('fd-backup — arguments and configuration', () => {
  it.each([
    [[], /usage/],
    [['production'], /expected platform\|sites/],
    [['sites', 'extra'], /usage/],
    [['../../etc'], /expected platform\|sites/],
  ])('refuses %j', (args, message) => {
    const r = runAgent(box, args as string[]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(message);
    expect(resticCalls()).toEqual([]);
  });

  /**
   * §6.17: `set -f` стоял только вокруг разбора PG_DATABASES, а циклы
   * INCLUDE_PATHS/EXCLUDE_PATHS оставались голыми. Разбиение на слова там
   * нужно (это формат значения), а вот РАСКРЫТИЕ ГЛОБОВ — нет: bash
   * раскрывал `*` по файловой системе ДО restic, и вместо шаблона тот
   * получал список каталогов, замороженный на момент прогона. Проект,
   * созданный назавтра, под такой exclude уже не попадал — при зелёном
   * отчёте. А `EXCLUDE_PATHS` с глобами — это НЕ экзотика: ровно такую
   * строку панель и пишет.
   */
  it('передаёт глобы EXCLUDE_PATHS/INCLUDE_PATHS в restic шаблоном, а не раскрытым списком', () => {
    makeProject(box, 'proj1');
    mkdirSync(join(box.srv, 'proj1', 'shared', '.cache'), { recursive: true });
    mkdirSync(join(box.srv, 'proj1', 'shared', 'tmp'), { recursive: true });
    const excludeGlob = `${box.srv}/*/shared/tmp`;
    const includeGlob = `${box.srv}/*/shared`;
    writeConf(
      box,
      'sites',
      `SITES_ROOT=${box.srv}\nEXCLUDE_PATHS=${excludeGlob}\nINCLUDE_PATHS=${includeGlob}\n`,
    );

    const r = runAgent(box, ['sites']);
    expect(r.status).toBe(0);

    const call = backupCall();
    // Шаблон уехал ДОСЛОВНО — не `<srv>/proj1/shared/tmp`.
    expect(call).toContain(`--exclude ${excludeGlob}`);
    expect(call).not.toContain(join(box.srv, 'proj1', 'shared', 'tmp'));
    // INCLUDE_PATHS фильтруется по `[[ -e ]]`, и глоб как ПУТЬ не
    // существует — значит он и не должен доехать. Проверяем главное: список
    // не подменился раскрытым `<srv>/proj1/shared`.
    expect(call).not.toContain(join(box.srv, 'proj1', 'shared') + ' ');
  });

  it('refuses to run without a repository instead of "backing up" into nothing', () => {
    unlinkSync(join(box.etc, 'sites.env'));
    const r = runAgent(box, ['sites'], { RESTIC_REPOSITORY: '' });

    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/RESTIC_REPOSITORY is not set/);
    expect(resticCalls()).toEqual([]);
  });

  /**
   * BKP-F4 (живой прогон 2026-08-16): вендоренный sqlite3 был -x, но не
   * запускался (слинкован с GLIBC_2.38, Debian 12 даёт 2.36). Каждая база
   * сайта тихо уезжала сырой копией, а прогон рапортовал успех. Агент
   * обязан отказаться работать, а не отдать бэкап, которому нельзя верить.
   */
  it('refuses the sites run when no sqlite3 actually RUNS (not just exists)', () => {
    // Shadows the real sqlite3 in the sandbox PATH: present, executable, and
    // dead on every call — the exact shape the glibc mismatch had on a host.
    writeFileSync(
      join(box.bin, 'sqlite3'),
      '#!/bin/sh\necho "sqlite3: symbol lookup error: version GLIBC_2.38 not found" >&2\nexit 1\n',
    );
    chmodSync(join(box.bin, 'sqlite3'), 0o755);

    const r = runAgent(box, ['sites']);

    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/no working sqlite3/);
    // Nothing was uploaded: a backup nobody can restore must not be created
    // in the first place.
    expect(resticCalls()).toEqual([]);
  });

  it('ignores an unknown key in the conf file but keeps going', () => {
    writeConf(box, 'sites', `SITES_ROOT=${box.srv}\nEVIL_KEY=1\n`);
    const r = runAgent(box, ['sites']);

    expect(r.status).toBe(0);
    expect(r.stderr).toMatch(/unknown key EVIL_KEY/);
    expect((result().warnings as string[]).join(' ')).toMatch(/EVIL_KEY/);
  });

  it('treats RESTIC_BIN in the conf file as an unknown key, never as an interpreter (SEC-1)', () => {
    // Defense in depth behind the helper's allowlist: even if a RESTIC_BIN line
    // reached the conf file by any route, the agent must not execute it. It
    // takes the executable path from the environment only (see the header of
    // scripts/fd-backup), so a planted conf key is inert.
    const trap = join(box.root, 'pwned.sh');
    writeFileSync(trap, `#!/bin/sh\ntouch "${join(box.root, 'PWNED')}"\n`);
    chmodSync(trap, 0o755);
    writeConf(box, 'sites', `SITES_ROOT=${box.srv}\nRESTIC_BIN=${trap}\n`);

    const r = runAgent(box, ['sites']);

    expect(r.stderr).toMatch(/unknown key RESTIC_BIN/);
    // The stub restic (from PATH) ran; the planted script did not.
    expect(existsSync(join(box.root, 'PWNED'))).toBe(false);
    expect(resticCalls().some((c) => c.startsWith('backup'))).toBe(true);
  });
});

describe.skipIf(!HAS_SQLITE3)('fd-backup — sites instance', () => {
  it('snapshots every site database and excludes the live files it replaced', () => {
    const db = makeProject(box, 'site-a');
    const keep = join(box.root, 'kept');

    const r = runAgent(box, ['sites'], { FAKE_RESTIC_KEEP: keep });
    expect(r.status).toBe(0);

    const call = backupCall();
    expect(call).toContain('--tag fd');
    expect(call).toContain('--tag instance:sites');
    // The live database and both sidecars must be out of the file backup:
    // a byte-copy of an open SQLite file is "database disk image is malformed".
    expect(call).toContain(`--exclude ${db} `);
    expect(call).toContain(`--exclude ${db}-wal `);
    expect(call).toContain(`--exclude ${db}-shm `);
    // Code lives in git; the cache is rebuilt. Both anchored to the root.
    expect(call).toContain(`--exclude ${box.srv}/*/releases`);
    expect(call).toContain(`--exclude ${box.srv}/*/shared/.cache`);
    // The credentials directory never goes into the repository it unlocks.
    expect(call).toContain(`--exclude ${box.etc}`);
    expect(call).toContain(box.srv);

    // The staged snapshot is a valid database with the rows of the original.
    const staged = join(keep, 'db', 'site-a', 'shared', 'data', 'site.db');
    expect(existsSync(staged)).toBe(true);
    const rows = spawnSync('sqlite3', [staged, 'SELECT count(*) FROM t'], { encoding: 'utf8' });
    expect(rows.stdout.trim()).toBe('3');
  });

  it('writes a manifest INSIDE the snapshot, with the project ownership map', () => {
    makeProject(box, 'site-a');
    const keep = join(box.root, 'kept');

    runAgent(box, ['sites'], { FAKE_RESTIC_KEEP: keep });

    const manifest = JSON.parse(readFileSync(join(keep, 'manifest.json'), 'utf8'));
    expect(manifest.manifest_version).toBe(1);
    expect(manifest.scope).toBe('sites');
    expect(manifest.db).toHaveLength(1);
    expect(manifest.db[0].quick_check).toBe('ok');
    expect(manifest.db[0].page_count).toBeGreaterThan(0);
    // `useradd --system` hands out fresh ids on a new host, so the mapping has
    // to travel with the data or a restore silently loses file ownership.
    expect(manifest.users[0].project).toBe('site-a');
    expect(typeof manifest.users[0].uid).toBe('number');
  });

  /**
   * §6.17: `[[ -d "${proj}shared/data" ]]` РАЗЫМЕНОВЫВАЕТ симлинк, а `find`
   * без флага — нет. На проекте, где `shared/data` сам симлинк на другой
   * каталог (обычная раскладка, когда данные вынесены на отдельный том),
   * условие пропускало дальше, а обход находил ноль файлов: `"db":[]` и
   * ЗЕЛЁНЫЙ отчёт при снимке без единой базы.
   *
   * Хуже: живые файлы за таким симлинком не попадают в снимок и обычным
   * путём — restic симлинки тоже не разыменовывает, — то есть staged-копия
   * была ЕДИНСТВЕННОЙ, и её не делали.
   */
  it('стейджит базы, когда shared/data сам симлинк на другой каталог', () => {
    // Проект без своего data/, вместо него — ссылка на том с данными.
    const projDir = join(box.srv, 'site-a');
    mkdirSync(join(projDir, 'shared'), { recursive: true });
    writeFileSync(join(projDir, 'shared', '.env'), 'SECRET=1\n');
    const volume = join(box.root, 'data-volume');
    mkdirSync(volume, { recursive: true });
    makeSqliteDb(join(volume, 'site.db'), 3);
    symlinkSync(volume, join(projDir, 'shared', 'data'));

    const keep = join(box.root, 'kept');
    const r = runAgent(box, ['sites'], { FAKE_RESTIC_KEEP: keep });

    expect(r.status).toBe(0);
    const dbs = result().db as { path: string }[];
    expect(dbs.map((d) => d.path)).toEqual(['db/site-a/shared/data/site.db']);
    // Staged-копия реально лежит в снимке, а не только упомянута в отчёте.
    expect(existsSync(join(keep, 'db', 'site-a', 'shared', 'data', 'site.db'))).toBe(true);
  });

  /**
   * Вторая половина того же правила: `-H` разыменовывает ТОЛЬКО аргумент
   * командной строки. Симлинк ВНУТРИ shared/data по-прежнему не следуется —
   * иначе сайт мог бы утащить в снимок произвольный файл хоста.
   */
  it('и по-прежнему не идёт по симлинку ВНУТРИ shared/data', () => {
    makeProject(box, 'site-a');
    const secret = join(box.root, 'secret.db');
    makeSqliteDb(secret, 1);
    symlinkSync(secret, join(box.srv, 'site-a', 'shared', 'data', 'stolen.db'));

    const r = runAgent(box, ['sites']);

    expect(r.status).toBe(0);
    const dbs = result().db as { path: string }[];
    expect(dbs.map((d) => d.path)).toEqual(['db/site-a/shared/data/site.db']);
  });

  it('reports a database it could not snapshot AND keeps the live file in the backup', () => {
    makeProject(box, 'site-a');
    const broken = join(box.srv, 'site-a', 'shared', 'data', 'broken.db');
    writeFileSync(broken, 'this is not a SQLite file at all');

    const r = runAgent(box, ['sites']);

    expect(r.status).toBe(0);
    expect(r.stderr).toMatch(/snapshot failed/);
    const failed = result().db_failed as { path: string }[];
    expect(failed.map((f) => f.path)).toEqual(['site-a/shared/data/broken.db']);
    // NOT excluded: a byte copy of a database nobody can open beats a hole.
    expect(backupCall()).not.toContain(`--exclude ${broken} `);
  });

  it('survives a sites root that does not exist yet', () => {
    writeConf(box, 'sites', `SITES_ROOT=${join(box.root, 'no-such-root')}\n`);
    const r = runAgent(box, ['sites']);

    expect(r.status).toBe(0);
    expect(r.stderr).toMatch(/does not exist/);
  });

  it('excludes the credentials directory even on a server with no projects (SEC-4)', () => {
    // The bug: on a fresh server /etc/frostdeploy is still backed up (base-dirs,
    // Caddy), and CONF_DIR lives under it holding sites.env (the S3 key) and
    // repo-password-sites. If the exclude sat inside the "has projects" branch,
    // those creds would ride into the very repository they unlock.
    writeConf(box, 'sites', `SITES_ROOT=${join(box.root, 'no-such-root')}\n`);
    runAgent(box, ['sites']);

    expect(backupCall()).toContain(`--exclude ${box.etc}`);
  });
});

describe('fd-backup — repository lifecycle and exit codes', () => {
  it('initialises the repository on the first run, without a separate step', () => {
    const r = runAgent(box, ['sites'], { FAKE_RESTIC_NO_REPO: '1' });

    expect(r.status).toBe(0);
    const calls = resticCalls().map((c) => c.split(' ')[0]);
    expect(calls).toEqual(['snapshots', 'init', 'backup']);
  });

  it('does not re-initialise a repository that already answers', () => {
    runAgent(box, ['sites']);
    expect(resticCalls().map((c) => c.split(' ')[0])).toEqual(['snapshots', 'backup']);
  });

  it("exits with restic's own exit code and still records the run", () => {
    const r = runAgent(box, ['sites'], { FAKE_RESTIC_FAIL: '1' });

    expect(r.status).toBe(1);
    const json = result();
    expect(json.ok).toBe(false);
    expect(json.exit_code).toBe(1);
  });

  /**
   * RC=3 у restic — «часть файлов не прочитана, снимок СОЗДАН». Аудит
   * 2026-08-17: агент считал это провалом (красный юнит + OnFailure-алерт на
   * штатной ситуации), панель — успехом (isResticRunOk: 0||3); строка в БД
   * была зелёной и молчаливой при кричащем хосте. Согласовано в сторону
   * панели: ok:true, наружу 0 (юнит зелёный), exit_code:3 в отчёте сохранён —
   * панель по нему знает, что прогон был частичным.
   */
  it('RC=3: снимок создан — ok:true, наружу 0, код 3 сохранён в отчёте', () => {
    const r = runAgent(box, ['sites'], { FAKE_RESTIC_FAIL: '3' });

    expect(r.status).toBe(0);
    const json = result();
    expect(json.ok).toBe(true);
    expect(json.exit_code).toBe(3);
  });

  it('records restic’s summary line for the panel to pick up', () => {
    runAgent(box, ['sites']);
    const summary = result().restic_summary as Record<string, unknown>;
    expect(summary.snapshot_id).toBe('deadbeef');
    expect(summary.files_new).toBe(7);
  });

  it('cleans staging even when restic fails', () => {
    runAgent(box, ['sites'], { FAKE_RESTIC_FAIL: '1' });
    // Staging holds decrypted copies of client databases. Leaving them behind
    // would grow a second, unencrypted copy of every site on the host.
    expect(stagingLeftovers()).toEqual([]);
  });

  it('cleans staging when the run is killed mid-upload', async () => {
    // RuntimeMaxSec=3600 in the unit ends a stuck run exactly this way:
    // SIGTERM to the whole control group. The EXIT trap — not the happy path —
    // is what keeps client databases from piling up in staging afterwards.
    const child = spawn('bash', [join(ROOT, 'scripts', 'fd-backup'), 'sites'], {
      env: { ...box.env, FAKE_RESTIC_SLEEP: '30' },
      detached: true, // own process group, so the signal reaches restic too
      stdio: 'ignore',
    });
    const exited = new Promise<number | null>((res) => child.once('exit', (code) => res(code)));

    const staging = join(box.state, 'staging');
    for (let i = 0; i < 100 && readdirSafe(staging).length === 0; i++) {
      await new Promise((res) => setTimeout(res, 50));
    }
    expect(readdirSafe(staging), 'staging was never created — nothing was killed').not.toEqual([]);

    process.kill(-(child.pid as number), 'SIGTERM');
    await exited;

    expect(stagingLeftovers()).toEqual([]);
  }, 20_000);

  it('sweeps debris left by a SIGKILLed predecessor before it starts (Q5)', () => {
    // RuntimeMaxSec → SIGTERM → 90s → SIGKILL, and SIGKILL runs no trap. A run
    // cut down that way leaves its staging dir (unencrypted DB copies), its
    // .ndjson sibling and a half-written result tempfile. Under the per-instance
    // lock the next run owns them exclusively and must clear them, or they pile
    // up night after night.
    const staging = join(box.state, 'staging');
    mkdirSync(staging, { recursive: true });
    const staleDir = join(staging, 'sites.DEADBEEF');
    mkdirSync(staleDir, { recursive: true });
    writeFileSync(join(staleDir, 'site.db'), 'unencrypted client data');
    writeFileSync(join(staging, 'sites.DEADBEEF.ndjson'), 'partial');
    writeFileSync(join(box.state, 'last-sites.json.tmp.999'), '{');

    const r = runAgent(box, ['sites']);

    expect(r.status).toBe(0);
    expect(existsSync(staleDir)).toBe(false);
    expect(existsSync(join(staging, 'sites.DEADBEEF.ndjson'))).toBe(false);
    expect(existsSync(join(box.state, 'last-sites.json.tmp.999'))).toBe(false);
    // The current run's own result is written, not swept.
    expect(existsSync(join(box.state, 'last-sites.json'))).toBe(true);
  });
});

describe.skipIf(!CAN_LOCK)('fd-backup — locking', () => {
  it('exits 0 without touching restic when another run holds the lock', () => {
    // Two timers firing over a slow upload is normal operation, not a failure:
    // exiting non-zero here would fire the OnFailure alert every night.
    const lockFile = join(box.state, 'lock-sites');
    mkdirSync(box.state, { recursive: true });
    writeFileSync(lockFile, '');

    const holder = spawnSync(
      'sh',
      [
        '-c',
        `exec 9>"$1"; if command -v flock >/dev/null 2>&1 && flock -n 9; then
           "$2" sites; echo "AGENT_RC=$?"
         else exit 70; fi`,
        '_',
        lockFile,
        join(ROOT, 'scripts', 'fd-backup'),
      ],
      { env: box.env, encoding: 'utf8' },
    );

    expect(holder.status, holder.stderr).toBe(0);
    expect(holder.stdout).toContain('AGENT_RC=0');
    expect(holder.stderr).toMatch(/another sites run holds the lock/);
    expect(resticCalls()).toEqual([]);
  });
});

describe('fd-backup — platform instance', () => {
  const fakeSnapshotTool = (): string => {
    const tool = join(box.root, 'fd-snapshot.js');
    writeFileSync(
      tool,
      `import { mkdirSync, writeFileSync } from 'node:fs';
       import { join } from 'node:path';
       const out = process.argv[process.argv.indexOf('--out') + 1];
       if (process.env.FAKE_SNAPSHOT_FAIL) { console.error('boom'); process.exit(1); }
       // BKP-F9: инструмент, вызванный по пути через симлинк релиза, выходил
       // нулём НЕ ВЫПОЛНИВ ничего. Ноль без результата — не успех.
       if (process.env.FAKE_SNAPSHOT_SILENT) { process.exit(0); }
       mkdirSync(out, { recursive: true });
       if (!process.env.FAKE_SNAPSHOT_EMPTY) {
         writeFileSync(join(out, 'data.db'), 'panel database bytes');
       }
       // Контракт stdout настоящего инструмента: ровно одна строка JSON.
       console.log(JSON.stringify({ ok: true, files: 1, skew_seconds: 0, manifest: out }));
      `,
    );
    return tool;
  };

  beforeEach(() => {
    writeEnv(box, 'platform', 'RESTIC_REPOSITORY=local:/tmp/platform-repo\n');
  });

  // The snapshot tool and node path come from the ENVIRONMENT, never the conf
  // file — a settable executable path there would let the panel choose what
  // runs as the agent (SEC-1). The test uses that same env channel.
  const toolEnv = (): NodeJS.ProcessEnv => ({
    FD_BACKUP_SNAPSHOT_JS: fakeSnapshotTool(),
    FD_BACKUP_NODE_BIN: process.execPath,
  });

  it('runs the panel snapshot tool into staging and backs the result up', () => {
    const keep = join(box.root, 'kept-platform');

    const r = runAgent(box, ['platform'], { ...toolEnv(), FAKE_RESTIC_KEEP: keep });

    expect(r.status).toBe(0);
    expect(backupCall()).toContain('--tag instance:platform');
    expect(readFileSync(join(keep, 'platform', 'data.db'), 'utf8')).toBe('panel database bytes');
  });

  it('fails loudly, and backs nothing up, when the snapshot tool fails', () => {
    const r = runAgent(box, ['platform'], { ...toolEnv(), FAKE_SNAPSHOT_FAIL: '1' });

    // A "successful" backup missing data.db is the worst possible outcome:
    // it would look like a healthy platform backup for months.
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/fd-snapshot failed/);
    expect(resticCalls().filter((c) => c.startsWith('backup'))).toEqual([]);
    expect(stagingLeftovers()).toEqual([]);
  });

  /**
   * BKP-F9, живой прогон 2026-08-16 — самая дорогая находка прогона.
   *
   * `fd-snapshot.js`, запущенный по пути через симлинк релиза
   * (`/opt/frostdeploy/current/tools/…`), не выполнял главную функцию и выходил
   * КОДОМ 0, ничего не напечатав и ничего не записав. Проверки `|| die` тут
   * недостаточно: она смотрит только на код. Агент положил в репозиторий
   * пустой staging (271 байт — один манифест) и записал зелёный прогон.
   *
   * Первопричина починена в isMainModule(), но инструмент — отдельный файл,
   * который ездит отдельно; агент обязан требовать доказательство работы.
   */
  it('не верит нулю без результата: пустой stdout — это провал, а не успех', () => {
    const r = runAgent(box, ['platform'], { ...toolEnv(), FAKE_SNAPSHOT_SILENT: '1' });

    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/printed no result line/);
    expect(resticCalls().filter((c) => c.startsWith('backup'))).toEqual([]);
    expect(stagingLeftovers()).toEqual([]);
  });

  /**
   * BKP-F10: упавший прогон обязан ПЕРЕПИСАТЬ отчёт, а не оставить чужой.
   *
   * last-<instance>.json — один файл на инстанс. Пока падение просто выходило,
   * на диске оставался отчёт предыдущего прогона с `ok:true`, и панель рисовала
   * успех поверх провала (живой прогон 2026-08-16). Панель теперь ещё и
   * проверяет свежесть, но отчёт о падении несёт ПРИЧИНУ — её видно в
   * интерфейсе, а не только в journal на чужом сервере.
   */
  it('переписывает отчёт предыдущего прогона, когда падает', () => {
    const stale = {
      instance: 'platform',
      ok: true,
      exit_code: 0,
      started_at: '2020-01-01T00:00:00Z',
      restic_summary: { message_type: 'summary', snapshot_id: 'вчерашний' },
    };
    writeFileSync(join(box.state, 'last-platform.json'), JSON.stringify(stale));

    const r = runAgent(box, ['platform'], { ...toolEnv(), FAKE_SNAPSHOT_FAIL: '1' });

    expect(r.status).toBe(1);
    const written = result('platform');
    expect(written.ok).toBe(false);
    expect(written.exit_code).toBe(1);
    expect(written.error).toMatch(/fd-snapshot failed/);
    expect(written.restic_summary).toBeNull();
    expect(written.started_at).not.toBe('2020-01-01T00:00:00Z');
  });

  it('не верит и напечатанному: пустой каталог снимка — тоже провал', () => {
    const r = runAgent(box, ['platform'], { ...toolEnv(), FAKE_SNAPSHOT_EMPTY: '1' });

    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/empty/);
    expect(resticCalls().filter((c) => c.startsWith('backup'))).toEqual([]);
  });

  it('refuses when the snapshot tool is missing (a client server is not the panel)', () => {
    const r = runAgent(box, ['platform'], { FD_BACKUP_SNAPSHOT_JS: join(box.root, 'nope.js') });

    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/not found/);
  });
});

// ─── The named risk of this task ────────────────────────────────────────────
//
// Spec §9.1 chose VACUUM INTO; the open question was whether the sqlite3 CLI
// can still run it when the source is opened READ-ONLY — which is the only way
// this agent may ever touch a client's live database, since CAP_DAC_READ_SEARCH
// grants reads and searches and nothing else.
describe.skipIf(!HAS_SQLITE3)('fd-backup — named risk: readonly VACUUM INTO', () => {
  const sqlite = (args: string[]) => spawnSync('sqlite3', args, { encoding: 'utf8' });

  it('`sqlite3 -readonly` runs VACUUM INTO and does not modify the source', () => {
    const db = join(box.root, 'plain.db');
    makeSqliteDb(db, 5);
    const before = readFileSync(db);
    const dest = join(box.root, 'out.db');

    const r = sqlite(['-readonly', db, `VACUUM INTO '${dest}'`]);

    expect(r.status, r.stderr).toBe(0);
    expect(sqlite([dest, 'SELECT count(*) FROM t']).stdout.trim()).toBe('5');
    expect(readFileSync(db).equals(before)).toBe(true);
  });

  it.skipIf(!HAS_PYTHON3)(
    'snapshots a WAL database under an ACTIVE writer, WAL content included',
    async () => {
      // The topology from spec §9.1: a foreign process is committing while the
      // snapshot is taken. `.backup` never converges here; VACUUM INTO does.
      const db = makeProject(box, 'busy-site');
      const writer = spawnWriter(db);
      try {
        await waitForLine(writer, 'WRITER_READY');
        const keep = join(box.root, 'kept-busy');

        const r = runAgent(box, ['sites'], { FAKE_RESTIC_KEEP: keep });

        expect(r.status, r.stderr).toBe(0);
        const staged = join(keep, 'db', 'busy-site', 'shared', 'data', 'site.db');
        expect(sqlite([staged, 'PRAGMA quick_check']).stdout.trim()).toBe('ok');
        // Strictly more than the 3 seeded rows: a read-only reader that could
        // not see the WAL would be stuck at the last checkpoint, and that is
        // precisely the silent-data-loss failure this test exists to exclude.
        const rows = Number(sqlite([staged, 'SELECT count(*) FROM t']).stdout.trim());
        expect(rows).toBeGreaterThan(3);
      } finally {
        writer.kill('SIGKILL');
      }
    },
    30_000,
  );

  it.skipIf(process.getuid?.() === 0)(
    'falls back to immutable=1 for a WAL database whose -shm is gone and cannot be recreated',
    () => {
      // This is the ONE configuration where a read-only open fails outright
      // ("unable to open database file"): the database header says WAL, the
      // -shm is absent, and the reader may not create it — exactly what
      // CAP_DAC_READ_SEARCH gives an agent looking at an idle site.
      const db = makeProject(box, 'idle-site');
      const dataDir = join(box.srv, 'idle-site', 'shared', 'data');
      for (const sidecar of ['site.db-wal', 'site.db-shm']) {
        if (existsSync(join(dataDir, sidecar))) unlinkSync(join(dataDir, sidecar));
      }
      chmodSync(db, 0o444);
      chmodSync(dataDir, 0o555);

      // Ground truth first: without the fallback there would be no snapshot.
      // The exact failure SHAPE is platform-dependent — macOS's VFS reports
      // CANTOPEN (exit 1, "unable to open database file"), Linux reports
      // SQLITE_READONLY_CANTINIT (exit 8, "attempt to write a readonly
      // database") — both mean "read-only reader cannot initialise the WAL
      // machinery without an -shm". The agent's fallback accepts both.
      const plain = spawnSync(
        'sqlite3',
        ['-readonly', db, `VACUUM INTO '${join(box.root, 'x.db')}'`],
        {
          encoding: 'utf8',
        },
      );
      expect(plain.status).not.toBe(0);
      expect(plain.stderr).toMatch(
        /unable to open database file|attempt to write a readonly database/,
      );

      const keep = join(box.root, 'kept-idle');
      const r = runAgent(box, ['sites'], { FAKE_RESTIC_KEEP: keep });

      expect(r.status, r.stderr).toBe(0);
      expect((result().warnings as string[]).join(' ')).toMatch(/immutable=1/);
      const staged = join(keep, 'db', 'idle-site', 'shared', 'data', 'site.db');
      expect(
        spawnSync('sqlite3', [staged, 'PRAGMA quick_check'], { encoding: 'utf8' }).stdout.trim(),
      ).toBe('ok');
      // Because the immutable snapshot MIGHT lack uncheckpointed WAL, the live
      // file is NOT excluded — a byte-exact copy travels too (SEC-3).
      expect(backupCall()).not.toContain(`--exclude ${db} `);
    },
  );

  it.skipIf(!HAS_PYTHON3 || process.getuid?.() === 0)(
    'refuses the immutable fallback when the -wal is NON-empty, keeping the live file instead of a truncated snapshot',
    () => {
      // SEC-3, the data-loss case. A WAL-mode database with committed-but-not-
      // checkpointed transactions in a NON-empty -wal, whose -shm is gone and
      // whose files are read-only, makes `-readonly` fail with CANTOPEN — the
      // same error as the idle case above. But here immutable=1 could read the
      // main file and SILENTLY DROP everything in the -wal, and quick_check
      // (which validates the destination's b-tree, not WAL application) would
      // still say "ok". So the agent must NOT take the fallback: it records a
      // failure and lets restic back up the live .db/-wal/-shm byte-for-byte,
      // from which a restore recovers the full database.
      const db = makeProject(box, 'wal-site');
      const dataDir = join(box.srv, 'wal-site', 'shared', 'data');
      // Rewrite the database leaving a large, uncheckpointed -wal on disk.
      const writer = `import sqlite3, sys, os
c = sqlite3.connect(sys.argv[1])
c.execute("pragma journal_mode=wal")
c.execute("pragma wal_autocheckpoint=0")
for _ in range(50):
    c.execute("insert into t values (?)", ('x' * 100,))
c.commit()
os._exit(0)  # skip cleanup so the -wal is NOT checkpointed away`;
      const w = spawnSync('python3', ['-c', writer, db], { encoding: 'utf8' });
      expect(w.status, w.stderr).toBe(0);
      const walBytes = existsSync(`${db}-wal`) ? statSync(`${db}-wal`).size : 0;
      expect(walBytes, 'test setup: -wal should be non-empty').toBeGreaterThan(0);

      if (existsSync(`${db}-shm`)) unlinkSync(`${db}-shm`);
      chmodSync(db, 0o444);
      chmodSync(`${db}-wal`, 0o444);
      chmodSync(dataDir, 0o555);

      const r = runAgent(box, ['sites']);

      expect(r.status, r.stderr).toBe(0);
      // Fallback NOT taken: no "immutable=1" claim, and the db is a failure.
      expect((result().warnings as string[]).join(' ')).not.toMatch(/immutable=1/);
      const failed = result().db_failed as { path: string }[];
      expect(failed.map((f) => f.path)).toContain('wal-site/shared/data/site.db');
      // The live file rides along byte-for-byte — the whole point.
      expect(backupCall()).not.toContain(`--exclude ${db} `);
    },
  );
});

describe.skipIf(!HAS_SQLITE3)('fd-backup — managed PostgreSQL (task П6)', () => {
  /**
   * Заглушка `pg_dump`. Настоящая цепочка после §6.23 —
   * `pg_dump -Fc -w -h /run/postgresql -d fdb_<slug>` СВОЕЙ ролью агента по
   * локальному сокету (peer-аутентификация), без sudo и без пароля.
   *
   * До этого здесь стояла пара заглушек sudo+fd-db, и она исправно
   * подтверждала форму вызова, которого на живом хосте не могло произойти:
   * `sudo` — setuid, а юнит агента держит `NoNewPrivileges=yes`. Стенд
   * поймал это на три недели позже тестов (BKP-F24) — потому теперь
   * проверяется форма вызова, который РАБОТАЕТ.
   */
  function stubPgDump(body: string): { pgDump: string; log: string } {
    const log = join(box.root, 'pg_dump.log');
    const pgDump = join(box.bin, 'pg_dump-stub');
    writeFileSync(pgDump, `#!/bin/sh\necho "$*" >> "${log}"\n${body}\n`);
    chmodSync(pgDump, 0o755);
    return { pgDump, log };
  }

  const PG_HOST = '/run/postgresql';
  const pgEnv = (pgDump: string): NodeJS.ProcessEnv => ({
    FD_BACKUP_PG_DUMP_BIN: pgDump,
    FD_BACKUP_PG_HOST: PG_HOST,
  });

  it('dumps every listed database into pg/<slug>.dump and lists it in the manifest', () => {
    makeProject(box, 'shop');
    writeConf(box, 'sites', `SITES_ROOT=${box.srv}\nPG_DATABASES=shop,les-mubles\n`);
    const { pgDump, log } = stubPgDump('printf "PGDMP-%s" "${6#fdb_}"');
    const keep = join(box.root, 'kept-pg');

    const r = runAgent(box, ['sites'], { ...pgEnv(pgDump), FAKE_RESTIC_KEEP: keep });

    expect(r.status).toBe(0);
    // Форма вызова целиком, по одному на слаг. Каждый флаг несущий:
    // `-Fc` — custom format, которым восстанавливает runbook 07; `-w` —
    // никогда не спрашивать пароль (у роли его нет, приглашение означало бы
    // попадание не туда и висящий до таймаута прогон); `-h <каталог>` —
    // именно unix-сокет, потому что peer-аутентификация работает только там,
    // а через TCP pg_hba потребует scram; `-d fdb_<slug>` — имя выведено,
    // а не принято снаружи. Дефис в слаге превращается в подчёркивание, как
    // у fd-db: `les-mubles` → `fdb_les_mubles`.
    expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual([
      `-Fc -w -h ${PG_HOST} -d fdb_shop`,
      `-Fc -w -h ${PG_HOST} -d fdb_les_mubles`,
    ]);
    expect(readFileSync(join(keep, 'pg', 'shop.dump'), 'utf8')).toBe('PGDMP-shop');
    expect(readFileSync(join(keep, 'pg', 'les-mubles.dump'), 'utf8')).toBe('PGDMP-les_mubles');

    const manifest = JSON.parse(readFileSync(join(keep, 'manifest.json'), 'utf8'));
    // The manifest carries the project each dump belongs to; a restore must
    // not have to infer that from a file-name convention.
    expect(manifest.pg.map((e: { slug: string }) => e.slug)).toEqual(['shop', 'les-mubles']);
    expect(manifest.pg[0].path).toBe('pg/shop.dump');
    expect(manifest.pg[0].bytes).toBeGreaterThan(0);
  });

  it('does nothing at all when PG_DATABASES is absent', () => {
    makeProject(box, 'shop');
    const { pgDump, log } = stubPgDump('printf "x"');

    const r = runAgent(box, ['sites'], pgEnv(pgDump));

    expect(r.status).toBe(0);
    expect(existsSync(log)).toBe(false);
    expect(result().pg).toEqual([]);
  });

  it('warns and keeps going when one dump fails — the rest of the snapshot still matters', () => {
    makeProject(box, 'shop');
    writeConf(box, 'sites', `SITES_ROOT=${box.srv}\nPG_DATABASES=broken,shop\n`);
    const { pgDump } = stubPgDump(
      '[ "$6" = "fdb_broken" ] && exit 1\nprintf "PGDMP-%s" "${6#fdb_}"',
    );
    const keep = join(box.root, 'kept-pg2');

    const r = runAgent(box, ['sites'], { ...pgEnv(pgDump), FAKE_RESTIC_KEEP: keep });

    // Non-zero here would fire the OnFailure alert and lose the whole night's
    // backup over one database.
    expect(r.status).toBe(0);
    expect((result().warnings as string[]).join(' ')).toMatch(/broken/);
    // The failed dump leaves NO file: a truncated or empty .dump in the
    // snapshot looks like a backup and restores into nothing.
    expect(existsSync(join(keep, 'pg', 'broken.dump'))).toBe(false);
    expect((result().pg as { slug: string }[]).map((e) => e.slug)).toEqual(['shop']);
  });

  it('refuses a 0-byte dump rather than shipping it as a backup', () => {
    makeProject(box, 'shop');
    writeConf(box, 'sites', `SITES_ROOT=${box.srv}\nPG_DATABASES=shop\n`);
    const { pgDump } = stubPgDump('exit 0');

    const r = runAgent(box, ['sites'], pgEnv(pgDump));

    expect(r.status).toBe(0);
    expect((result().warnings as string[]).join(' ')).toMatch(/0 bytes/);
    expect(result().pg).toEqual([]);
  });

  it('refuses a slug that is not a project slug, before it becomes a file name', () => {
    makeProject(box, 'shop');
    // fd-backup-config would never write this, but the agent validates the
    // value it reads rather than trusting the file it came from — the slug
    // becomes a path component in staging before the helper ever sees it.
    writeConf(box, 'sites', `SITES_ROOT=${box.srv}\nPG_DATABASES=../../etc/passwd\n`);
    const { pgDump, log } = stubPgDump('printf "x"');

    const r = runAgent(box, ['sites'], pgEnv(pgDump));

    expect(r.status).toBe(0);
    expect((result().warnings as string[]).join(' ')).toMatch(/refusing slug/);
    expect(existsSync(log)).toBe(false);
  });

  it('says so loudly when PG_DATABASES is set but pg_dump is not installed', () => {
    makeProject(box, 'shop');
    writeConf(box, 'sites', `SITES_ROOT=${box.srv}\nPG_DATABASES=shop\n`);

    const r = runAgent(box, ['sites'], {
      FD_BACKUP_PG_DUMP_BIN: join(box.root, 'no-such-pg_dump'),
    });

    expect(r.status).toBe(0);
    expect((result().warnings as string[]).join(' ')).toMatch(/NOT backed up/);
  });

  /**
   * BKP-F24 — предупреждение без причины стоило трёх недель.
   *
   * На стенде каждая ночь писала «dump <slug> failed» и ни слова о том,
   * почему: stderr уходил в /dev/null. Диагноз (setuid-`sudo` под
   * `NoNewPrivileges`) пришлось ставить вручную на живом хосте. Механизм
   * с тех пор заменён на peer-аутентификацию, но правило осталось: отказ
   * обязан приезжать С ПРИЧИНОЙ, иначе следующий такой же будет стоить
   * столько же.
   */
  it('несёт причину отказа в предупреждении, а не только сам факт', () => {
    makeProject(box, 'shop');
    writeConf(box, 'sites', `SITES_ROOT=${box.srv}\nPG_DATABASES=shop\n`);
    const { pgDump } = stubPgDump('echo "FATAL: role \\"fd-backup\\" does not exist" >&2\nexit 1');

    const r = runAgent(box, ['sites'], pgEnv(pgDump));

    expect(r.status).toBe(0);
    const warnings = (result().warnings as string[]).join(' ');
    expect(warnings).toMatch(/NOT in the snapshot/);
    expect(warnings).toMatch(/role "fd-backup" does not exist/);
  });

  it('не тащит в предупреждение сам дамп: stdout и stderr не перепутаны', () => {
    makeProject(box, 'shop');
    writeConf(box, 'sites', `SITES_ROOT=${box.srv}\nPG_DATABASES=shop\n`);
    // Порядок `2>&1 >file` легко написать наоборот, и тогда в отчёт уедет
    // содержимое базы — утечка данных в манифест, который читает панель.
    const { pgDump } = stubPgDump('printf "SECRET-ROW-DATA"\necho "real reason" >&2\nexit 1');

    runAgent(box, ['sites'], pgEnv(pgDump));

    const warnings = (result().warnings as string[]).join(' ');
    expect(warnings).toMatch(/real reason/);
    expect(warnings).not.toMatch(/SECRET-ROW-DATA/);
  });

  it('берёт только первую строку причины и ограничивает её длину', () => {
    makeProject(box, 'shop');
    writeConf(box, 'sites', `SITES_ROOT=${box.srv}\nPG_DATABASES=shop\n`);
    const { pgDump } = stubPgDump(
      `printf 'first line\\n%s\\n' "$(head -c 400 < /dev/zero | tr "\\0" y)" >&2\nexit 1`,
    );

    runAgent(box, ['sites'], pgEnv(pgDump));

    const warning = (result().warnings as string[]).find((w) => w.includes('NOT in the snapshot'));
    expect(warning).toBeDefined();
    expect(warning).toMatch(/first line/);
    expect(warning).not.toMatch(/yyyy/);
    expect((warning as string).length).toBeLessThan(320);
  });

  /**
   * Сторож по исходнику: путь через `sudo` не должен вернуться.
   *
   * Он выглядит безобидно и даже покрыт sudoers-грантом, но из юнита агента
   * недостижим по устройству (`NoNewPrivileges=yes` + setuid). Именно так
   * BKP-F24 и прожил три недели: поведенческий тест с заглушкой sudo был
   * зелёным, а на живом хосте не работало ничего.
   */
  it('дамп не ходит через sudo и не зовёт fd-db (сторож по исходнику)', () => {
    const src = readFileSync(join(ROOT, 'scripts', 'fd-backup'), 'utf8');
    const body = src.slice(src.indexOf('gather_pg()'), src.indexOf('gather_platform()'));
    const code = body
      .split('\n')
      .filter((l) => !l.trim().startsWith('#'))
      .join('\n');
    expect(code).not.toMatch(/sudo/);
    expect(code).not.toMatch(/fd-db|fd_db/);
    expect(code).toContain('pg_dump_bin');
  });
});

describe('fd-backup / fd-backup-config — one allowlist, two files', () => {
  const readList = (file: string, name: string): string[] => {
    const text = readFileSync(join(ROOT, 'scripts', file), 'utf8');
    const m = text.match(new RegExp(`^${name}="([^"]*)"`, 'm'));
    expect(m, `${name} not found in scripts/${file}`).not.toBeNull();
    return (m as RegExpMatchArray)[1].split(/\s+/).filter(Boolean).sort();
  };

  it.each(['CONF_KEYS', 'ENV_KEYS'])('%s is identical in the agent and in the helper', (name) => {
    // A key the helper writes and the agent ignores is a silent
    // misconfiguration: the panel reports success and the setting does
    // nothing at all.
    expect(readList('fd-backup', name)).toEqual(readList('fd-backup-config', name));
  });
});

/** A long-lived foreign writer, announcing its first successful commit. */
function spawnWriter(db: string): ChildProcess {
  const script = `import sqlite3, sys, time
c = sqlite3.connect(sys.argv[1])
c.execute("pragma journal_mode=wal")
announced = False
while True:
    try:
        c.execute("insert into t values ('x' * 200)")
        c.commit()
        if not announced:
            announced = True
            print("WRITER_READY", flush=True)
    except Exception:
        pass
    time.sleep(0.005)
`;
  return spawn('python3', ['-c', script, db], { stdio: ['ignore', 'pipe', 'ignore'] });
}

/** Resolves when the child prints `line`, rejects if it exits first. */
function waitForLine(child: ChildProcess, line: string): Promise<void> {
  return new Promise<void>((resolveP, reject) => {
    let buf = '';
    const onData = (chunk: Buffer): void => {
      buf += chunk.toString();
      if (buf.includes(line)) {
        cleanup();
        resolveP();
      }
    };
    const onExit = (code: number | null): void => {
      cleanup();
      reject(new Error(`writer exited (${code}) before announcing readiness`));
    };
    function cleanup(): void {
      child.stdout?.off('data', onData);
      child.off('exit', onExit);
    }
    child.stdout?.on('data', onData);
    child.once('exit', onExit);
  });
}
