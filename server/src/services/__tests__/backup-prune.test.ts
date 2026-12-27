import { describe, it, expect, beforeEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { servers, backupRuns } from '@fd/db';
import type { DbClient } from '@fd/db';
import type { Executor, ExecOpts, ExecResult } from '../../lib/executor/types.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

import { runPrune } from '../backup-prune.js';
import { DEFAULT_RETENTION } from '../backup-retention.js';
import { repoPasswordSettingKey, s3CredsSettingKey } from '../backup-provision.js';
import { setEncryptedSetting } from '../settings-service.js';

/**
 * `runPrune` never runs SSH — it runs the panel's OWN restic binary against
 * the server's bucket directly (stage 5 task 2's named decision, option B —
 * see backup-prune.ts's module doc). So unlike backup-orchestrator's tests,
 * this fake stands in for `LocalExecutor.exec`, not an SSH transport.
 */
function fakeExecutor(results: ExecResult[] = []) {
  const calls: Array<{ cmd: string; args: string[]; opts?: ExecOpts }> = [];
  let i = 0;
  const exec = vi.fn(async (cmd: string, args: string[], opts?: ExecOpts) => {
    calls.push({ cmd, args, opts });
    const r = results[i] ?? { stdout: '[]', stderr: '', exitCode: 0 };
    i++;
    return r;
  });
  const executor = {
    target: 'local',
    exec,
    execShell: vi.fn(),
    writeFile: vi.fn(),
    readFile: vi.fn(),
    fileExists: vi.fn(),
  } as unknown as Executor;
  return { executor, calls };
}

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

function seedServer(db: DbClient, id: string, isLocal = false): void {
  db.insert(servers).values({ id, name: id, host: '203.0.113.10', isLocal, sshKeyId: null }).run();
}

function configureServer(db: DbClient, serverId: string): void {
  setEncryptedSetting(db, repoPasswordSettingKey(serverId), 'repo-password-123');
  setEncryptedSetting(
    db,
    s3CredsSettingKey(serverId),
    JSON.stringify({
      endpoint: 'https://s3.cloud.ru',
      region: 'ru-central-1',
      bucket: 'fd-backups-srv-1',
      accessKey: 'AKIAEXAMPLE',
      secretKey: 'super-secret-key-value',
    }),
  );
}

function insertRun(
  db: DbClient,
  serverId: string,
  snapshotId: string,
  opts: { predeploy?: boolean; ok?: boolean } = {},
): void {
  db.insert(backupRuns)
    .values({
      serverId,
      scope: 'sites',
      instance: 'sites',
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      ok: opts.ok ?? true,
      snapshotId,
      predeploy: opts.predeploy ?? false,
    })
    .run();
}

/**
 * Снимки, как их отдаёт `restic snapshots --json`.
 *
 * Теги обязательны (BKP-F12): репозиторий один на сервер, слоя в нём два, и
 * prune обязан различать чей снимок. Раньше фикстура тегов не имела — то есть
 * моделировала репозиторий, которого не бывает, и вопрос «а не удалит ли prune
 * чужое» в тестах просто не возникал. Все тесты ниже гоняют инстанс `sites`,
 * он и стоит умолчанием; `tags` переопределяется там, где нужна смесь.
 */
function snapshotsJson(entries: { id: string; time: string; tags?: string[] }[]): string {
  return JSON.stringify(
    entries.map((e) => ({
      id: e.id,
      short_id: e.id.slice(0, 8),
      time: e.time,
      tags: e.tags ?? ['fd', 'instance:sites'],
    })),
  );
}

const NOW = () => new Date('2026-08-15T12:00:00Z');

// Малые фикстуры этого файла (2–3 снимка) целиком накрываются правилом
// keepLast (BKP-F20) — а тесты здесь про GFS, страховку и redaction, не про
// keepLast (у него свой блок в backup-retention.test.ts). Выключаем его
// точечно, чтобы фикстуры не раздувать.
const GFS_ONLY = { ...DEFAULT_RETENTION, keepLast: 0 };

describe('runPrune', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
  });

  it('throws for an unknown server id (caller bug, mirrors performBackupRun)', async () => {
    await expect(
      runPrune({ db, executor: fakeExecutor().executor }, { serverId: 'nope', instance: 'sites' }),
    ).rejects.toThrow(/Server nope not found/);
  });

  it('skips (does not call restic at all) when the server has no repo password / S3 creds', async () => {
    seedServer(db, 'srv-1');
    const { executor, calls } = fakeExecutor();

    const result = await runPrune(
      { db, executor, now: NOW, policy: GFS_ONLY },
      { serverId: 'srv-1', instance: 'sites' },
    );

    expect(result).toMatchObject({ ok: false, refused: false });
    expect(calls).toHaveLength(0);
  });

  it('lists snapshots, joins backup_runs, and forgets exactly the ids planForget would drop', async () => {
    seedServer(db, 'srv-1');
    configureServer(db, 'srv-1');

    // 3 daily snapshots, all recorded as ok in backup_runs. With the default
    // policy (keepDaily 10) all three would normally survive GFS — so make
    // the oldest one NOT the most recent (last-success protects only the
    // newest ok one) and give it a stale, forgettable shape by moving it
    // outside every window: predeploy=false, ok=true, but a full year old
    // (past keepYearly's 2-year edge only barely inside — use ok=false here
    // instead so it is unambiguous and does not depend on GFS bucket edges).
    insertRun(db, 'srv-1', 'a1111111', { ok: true });
    insertRun(db, 'srv-1', 'a2222222', { ok: true });
    insertRun(db, 'srv-1', 'a3333333', { ok: false }); // not the last success, not GFS-eligible

    const snapshots = snapshotsJson([
      { id: 'a1111111', time: '2026-08-15T02:30:00Z' }, // newest, ok — last-success
      { id: 'a2222222', time: '2026-08-14T02:30:00Z' }, // ok, within keepDaily
      { id: 'a3333333', time: '2020-01-01T02:30:00Z' }, // ok:false in backup_runs — forgettable
    ]);

    const { executor, calls } = fakeExecutor([
      { stdout: snapshots, stderr: '', exitCode: 0 }, // snapshots --json
      { stdout: '', stderr: '', exitCode: 0 }, // forget --prune
    ]);

    const result = await runPrune(
      { db, executor, now: NOW, policy: GFS_ONLY },
      { serverId: 'srv-1', instance: 'sites' },
    );

    expect(result).toEqual({
      ok: true,
      refused: false,
      keptCount: 2,
      forgottenCount: 1,
      error: null,
    });

    expect(calls).toHaveLength(2);
    expect(calls[0]!.args).toEqual(['snapshots', '--json', '--no-lock', '--tag', 'instance:sites']);
    expect(calls[1]!.args).toEqual(['forget', 'a3333333', '--prune', '--retry-lock=10m']);
    // Panel-side full credentials, never leaked to the client server (no SSH here at all).
    expect(calls[1]!.opts?.env?.AWS_ACCESS_KEY_ID).toBe('AKIAEXAMPLE');
    expect(calls[1]!.opts?.env?.RESTIC_REPOSITORY).toBe(
      's3:https://s3.cloud.ru/fd-backups-srv-1/repo',
    );
    expect(calls[1]!.opts?.cleanEnv).toBe(true);
  });

  it('treats a snapshot with no matching backup_runs row as ok=true, predeploy=false', async () => {
    seedServer(db, 'srv-1');
    configureServer(db, 'srv-1');
    // No backup_runs rows at all — restic is the only source of truth here.
    const snapshots = snapshotsJson([{ id: 'b1111111', time: '2026-08-15T02:30:00Z' }]);
    const { executor, calls } = fakeExecutor([{ stdout: snapshots, stderr: '', exitCode: 0 }]);

    const result = await runPrune(
      { db, executor, now: NOW, policy: GFS_ONLY },
      { serverId: 'srv-1', instance: 'sites' },
    );

    // Single snapshot, ok=true by restic-fact → last-success keeps it → nothing to forget.
    expect(result).toEqual({
      ok: true,
      refused: false,
      keptCount: 1,
      forgottenCount: 0,
      error: null,
    });
    expect(calls).toHaveLength(1); // no forget call — nothing to forget
  });

  it('is a no-op (never calls restic forget) when planForget keeps everything', async () => {
    seedServer(db, 'srv-1');
    configureServer(db, 'srv-1');
    insertRun(db, 'srv-1', 'c1111111', { ok: true });
    const snapshots = snapshotsJson([{ id: 'c1111111', time: '2026-08-15T02:30:00Z' }]);
    const { executor, calls } = fakeExecutor([{ stdout: snapshots, stderr: '', exitCode: 0 }]);

    const result = await runPrune(
      { db, executor, now: NOW, policy: GFS_ONLY },
      { serverId: 'srv-1', instance: 'sites' },
    );

    expect(result.forgottenCount).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls.some((c) => c.args[0] === 'forget')).toBe(false);
  });

  /**
   * BKP-F12, живой прогон 2026-08-17 — потеря данных.
   *
   * `[backup-prune] localsrv00000001/platform: kept 2, forgot 5` удалил
   * снимок платформы, снятый минутой раньше, и оставил два снимка sites:
   * листинг шёл без фильтра по тегу, а репозиторий один на сервер. Панель
   * уничтожила бэкап, который сама только что сделала.
   */
  describe('принадлежность слою (BKP-F12)', () => {
    it('не удаляет снимки соседнего инстанса, даже если они пришли в листинге', async () => {
      seedServer(db, 'srv-1');
      configureServer(db, 'srv-1');
      // Свежий снимок соседнего слоя + два своих, старых и неуспешных.
      insertRun(db, 'srv-1', 'p1111111', { ok: true });
      insertRun(db, 'srv-1', 's1111111', { ok: false });
      insertRun(db, 'srv-1', 's2222222', { ok: false });
      const snapshots = snapshotsJson([
        { id: 's1111111', time: '2026-08-01T02:30:00Z' },
        { id: 's2222222', time: '2026-08-02T02:30:00Z' },
        { id: 'p1111111', time: '2026-08-15T11:59:00Z', tags: ['fd', 'instance:platform'] },
      ]);
      const { executor, calls } = fakeExecutor([
        { stdout: snapshots, stderr: '', exitCode: 0 },
        { stdout: '', stderr: '', exitCode: 0 },
      ]);

      await runPrune(
        { db, executor, now: NOW, policy: GFS_ONLY },
        { serverId: 'srv-1', instance: 'sites' },
      );

      const forget = calls.find((c) => c.args[0] === 'forget');
      if (forget) {
        expect(forget.args).not.toContain('p1111111');
      }
    });

    it('снимок без тегов не трогает вовсе — опознать нельзя, удалять нельзя', async () => {
      seedServer(db, 'srv-1');
      configureServer(db, 'srv-1');
      insertRun(db, 'srv-1', 'u1111111', { ok: false });
      insertRun(db, 'srv-1', 's1111111', { ok: true });
      const snapshots = snapshotsJson([
        { id: 'u1111111', time: '2026-08-01T02:30:00Z', tags: [] },
        { id: 's1111111', time: '2026-08-14T02:30:00Z' },
      ]);
      const { executor, calls } = fakeExecutor([
        { stdout: snapshots, stderr: '', exitCode: 0 },
        { stdout: '', stderr: '', exitCode: 0 },
      ]);

      await runPrune(
        { db, executor, now: NOW, policy: GFS_ONLY },
        { serverId: 'srv-1', instance: 'sites' },
      );

      const forget = calls.find((c) => c.args[0] === 'forget');
      if (forget) {
        expect(forget.args).not.toContain('u1111111');
      }
    });

    it('страховка «не удалить всё» считается по СВОЕМУ слою, а не по смеси', async () => {
      seedServer(db, 'srv-1');
      configureServer(db, 'srv-1');
      // Свой слой: единственный снимок, неуспешный → planForget хочет снести
      // всё. Раньше чужой снимок в пуле делал вид, что «что-то осталось», и
      // страховка молчала.
      insertRun(db, 'srv-1', 's1111111', { ok: false });
      const snapshots = snapshotsJson([
        { id: 's1111111', time: '2026-08-14T02:30:00Z' },
        { id: 'p1111111', time: '2026-08-14T02:40:00Z', tags: ['fd', 'instance:platform'] },
      ]);
      const { executor, calls } = fakeExecutor([{ stdout: snapshots, stderr: '', exitCode: 0 }]);

      const result = await runPrune(
        { db, executor, now: NOW, policy: GFS_ONLY },
        { serverId: 'srv-1', instance: 'sites' },
      );

      expect(result.refused).toBe(true);
      expect(calls.some((c) => c.args[0] === 'forget')).toBe(false);
    });
  });

  describe('MANDATORY SAFETY NET — forget-to-zero refusal (independent of planForget)', () => {
    it('refuses when planForget would remove every snapshot (all ok=false, the documented edge case)', async () => {
      seedServer(db, 'srv-1');
      configureServer(db, 'srv-1');
      insertRun(db, 'srv-1', 'd1111111', { ok: false });
      insertRun(db, 'srv-1', 'd2222222', { ok: false });
      const snapshots = snapshotsJson([
        { id: 'd1111111', time: '2026-08-14T02:30:00Z' },
        { id: 'd2222222', time: '2026-08-13T02:30:00Z' },
      ]);
      const { executor, calls } = fakeExecutor([{ stdout: snapshots, stderr: '', exitCode: 0 }]);

      const result = await runPrune(
        { db, executor, now: NOW, policy: GFS_ONLY },
        { serverId: 'srv-1', instance: 'sites' },
      );

      expect(result.ok).toBe(false);
      expect(result.refused).toBe(true);
      expect(result.reason).toMatch(/remove every snapshot/);
      // The refusal must happen BEFORE any forget call is issued.
      expect(calls).toHaveLength(1); // only the snapshots listing, never forget
      expect(calls.some((c) => c.args[0] === 'forget')).toBe(false);
    });

    it('never deletes the single remaining snapshot in a one-snapshot repo with no ok run recorded', async () => {
      // Degenerate but real: a repo with exactly one snapshot, and that
      // snapshot's own backup_runs row (if any) says ok=false. planForget's
      // rule 1 (last-success) requires ok=true, so with zero ok snapshots
      // nothing is protected by that rule either — the safety net is the
      // only thing standing between this and forgetting the last copy.
      seedServer(db, 'srv-1');
      configureServer(db, 'srv-1');
      insertRun(db, 'srv-1', 'e1111111', { ok: false });
      const snapshots = snapshotsJson([{ id: 'e1111111', time: '2026-08-01T02:30:00Z' }]);
      const { executor, calls } = fakeExecutor([{ stdout: snapshots, stderr: '', exitCode: 0 }]);

      const result = await runPrune(
        { db, executor, now: NOW, policy: GFS_ONLY },
        { serverId: 'srv-1', instance: 'sites' },
      );

      expect(result.refused).toBe(true);
      expect(calls.some((c) => c.args[0] === 'forget')).toBe(false);
    });
  });

  it('reports a non-fatal failure (does not throw) when restic snapshots exits non-zero', async () => {
    seedServer(db, 'srv-1');
    configureServer(db, 'srv-1');
    const { executor } = fakeExecutor([
      { stdout: '', stderr: 'Fatal: unable to open repository', exitCode: 1 },
    ]);

    const result = await runPrune(
      { db, executor, now: NOW, policy: GFS_ONLY },
      { serverId: 'srv-1', instance: 'sites' },
    );

    expect(result.ok).toBe(false);
    expect(result.refused).toBe(false);
    expect(result.error).toMatch(/unable to open repository/);
  });

  // Coordinator hardening review (task5-2-3-report.md fix): allowNonZero:true
  // means restic's own stdout/stderr comes back UNREDACTED from spawnCollect
  // (spawn.ts only redacts on its own reject path) — runPrune must apply
  // redactValues([accessKey, secretKey]) itself before this text reaches
  // console.error or the JSON body of POST /servers/:id/prune, the same
  // discipline deploy-pipeline.ts/guest-pipeline.ts already apply around a
  // live secret (AUDIT C-4).
  describe('credential redaction in restic output (defense in depth, AUDIT C-4 discipline)', () => {
    const ACCESS_KEY = 'AKIAEXAMPLE';
    const SECRET_KEY = 'super-secret-key-value';

    it('masks the S3 access/secret key when restic snapshots fails and echoes them in stderr', async () => {
      seedServer(db, 'srv-1');
      configureServer(db, 'srv-1'); // accessKey/secretKey exactly ACCESS_KEY/SECRET_KEY above
      const { executor } = fakeExecutor([
        {
          stdout: '',
          stderr: `Fatal: unable to open repository: AccessDenied for key ${ACCESS_KEY} secret ${SECRET_KEY}`,
          exitCode: 1,
        },
      ]);
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const result = await runPrune(
        { db, executor, now: NOW, policy: GFS_ONLY },
        { serverId: 'srv-1', instance: 'sites' },
      );

      expect(result.ok).toBe(false);
      expect(result.error).not.toContain(ACCESS_KEY);
      expect(result.error).not.toContain(SECRET_KEY);
      expect(result.error).toMatch(/\*\*\*/);

      const logged = errSpy.mock.calls.map((c) => String(c[0]) + String(c[1] ?? '')).join('\n');
      expect(logged).not.toContain(ACCESS_KEY);
      expect(logged).not.toContain(SECRET_KEY);
      errSpy.mockRestore();
    });

    it('masks the S3 access/secret key when restic forget --prune fails and echoes them in stderr', async () => {
      seedServer(db, 'srv-1');
      configureServer(db, 'srv-1');
      insertRun(db, 'srv-1', 'g1111111', { ok: true });
      insertRun(db, 'srv-1', 'g2222222', { ok: false });
      const snapshots = snapshotsJson([
        { id: 'g1111111', time: '2026-08-15T02:30:00Z' },
        { id: 'g2222222', time: '2020-01-01T02:30:00Z' },
      ]);
      const { executor } = fakeExecutor([
        { stdout: snapshots, stderr: '', exitCode: 0 },
        {
          stdout: '',
          stderr: `unable to create lock: AccessDenied key=${ACCESS_KEY} secret=${SECRET_KEY}`,
          exitCode: 1,
        },
      ]);
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const result = await runPrune(
        { db, executor, now: NOW, policy: GFS_ONLY },
        { serverId: 'srv-1', instance: 'sites' },
      );

      expect(result.ok).toBe(false);
      expect(result.error).not.toContain(ACCESS_KEY);
      expect(result.error).not.toContain(SECRET_KEY);
      expect(result.error).toMatch(/\*\*\*/);

      const logged = errSpy.mock.calls.map((c) => String(c[0]) + String(c[1] ?? '')).join('\n');
      expect(logged).not.toContain(ACCESS_KEY);
      expect(logged).not.toContain(SECRET_KEY);
      errSpy.mockRestore();
    });
  });

  it('reports a non-fatal failure (does not throw) when restic forget --prune exits non-zero (e.g. lock contention)', async () => {
    seedServer(db, 'srv-1');
    configureServer(db, 'srv-1');
    insertRun(db, 'srv-1', 'f1111111', { ok: true });
    insertRun(db, 'srv-1', 'f2222222', { ok: false });
    const snapshots = snapshotsJson([
      { id: 'f1111111', time: '2026-08-15T02:30:00Z' },
      { id: 'f2222222', time: '2020-01-01T02:30:00Z' },
    ]);
    const { executor } = fakeExecutor([
      { stdout: snapshots, stderr: '', exitCode: 0 },
      { stdout: '', stderr: 'unable to create lock', exitCode: 1 },
    ]);

    const result = await runPrune(
      { db, executor, now: NOW, policy: GFS_ONLY },
      { serverId: 'srv-1', instance: 'sites' },
    );

    expect(result.ok).toBe(false);
    expect(result.refused).toBe(false);
    expect(result.error).toMatch(/unable to create lock/);
  });

  it('surfaces a transport-level rejection (spawn failure) as a non-fatal result too', async () => {
    seedServer(db, 'srv-1');
    configureServer(db, 'srv-1');
    const executor = {
      target: 'local',
      exec: vi.fn(async () => {
        throw new Error('Failed to execute restic: ENOENT');
      }),
      execShell: vi.fn(),
      writeFile: vi.fn(),
      readFile: vi.fn(),
      fileExists: vi.fn(),
    } as unknown as Executor;

    const result = await runPrune(
      { db, executor, now: NOW, policy: GFS_ONLY },
      { serverId: 'srv-1', instance: 'sites' },
    );

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/ENOENT/);
  });
});
