import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as schema from '@fd/db';
import { servers, restoreDrills } from '@fd/db';
import type { DbClient } from '@fd/db';
import type { Executor, ExecOpts, ExecResult } from '../../lib/executor/types.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

import {
  selectDrillTarget,
  listDrillCandidates,
  runDrill,
  runCheck,
  checkManifestFreshness,
  lastSuccessfulDrillAt,
  sweepOrphanedScratch,
  CHECK_READ_DATA_SUBSET,
  type DrillServerCandidate,
} from '../backup-drill.js';
import { repoPasswordSettingKey, s3CredsSettingKey } from '../backup-provision.js';
import { setEncryptedSetting } from '../settings-service.js';

/** Same fake-executor shape backup-prune.test.ts uses (runDrill/runCheck run panel-local restic). */
/**
 * Что делает НАСТОЯЩИЙ restic на успешном `restore` после сужения §6.17:
 * воспроизводит под target абсолютные пути снимка, то есть создаёт
 * `<target>/var/lib/frostdeploy-backup/staging/...`. Фейк обязан это делать,
 * иначе он изображает исход, которого не бывает — «restic вышел нулём и не
 * распаковал ничего», — и именно его дрилл теперь честно зовёт
 * `nothing_matched`.
 */
function materializeStaging(args: string[], result: ExecResult): void {
  if (args[0] !== 'restore' || result.exitCode !== 0) return;
  const targetIdx = args.indexOf('--target');
  const target = args[targetIdx + 1];
  if (!target) return;
  mkdirSync(join(target, 'var/lib/frostdeploy-backup/staging/sites.A1'), { recursive: true });
}

function fakeExecutor(results: ExecResult[] = []) {
  const calls: Array<{ cmd: string; args: string[]; opts?: ExecOpts }> = [];
  let i = 0;
  const exec = vi.fn(async (cmd: string, args: string[], opts?: ExecOpts) => {
    calls.push({ cmd, args, opts });
    const r = results[i] ?? { stdout: '', stderr: '', exitCode: 0 };
    i++;
    materializeStaging(args, r);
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

/**
 * Like `fakeExecutor`, but `exec` does NOT resolve on its own — the test
 * controls exactly when the "restore" call completes via `resolveExec`.
 * Used to simulate a drill still "in flight" (mid-restore) so a second
 * `runDrill` call made while the first is stuck can be observed hitting the
 * concurrency guard.
 */
function deferredExecutor() {
  const calls: Array<{ cmd: string; args: string[]; opts?: ExecOpts }> = [];
  let resolveExec: (r: ExecResult) => void = () => {};
  const pending = new Promise<ExecResult>((resolve) => {
    resolveExec = resolve;
  });
  const exec = vi.fn(async (cmd: string, args: string[], opts?: ExecOpts) => {
    calls.push({ cmd, args, opts });
    const r = await pending;
    materializeStaging(args, r);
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
  return { executor, calls, resolveExec };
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

const NOW = () => new Date('2026-08-15T12:00:00Z');

describe('selectDrillTarget', () => {
  it('picks the server with the oldest lastDrillSuccessAt among several', () => {
    const candidates: DrillServerCandidate[] = [
      {
        serverId: 'a',
        instance: 'sites',
        lastDrillSuccessAt: '2026-08-10T00:00:00Z',
        snapshotIds: ['s1', 's2'],
      },
      {
        serverId: 'b',
        instance: 'sites',
        lastDrillSuccessAt: '2026-08-01T00:00:00Z',
        snapshotIds: ['t1', 't2'],
      },
      {
        serverId: 'c',
        instance: 'sites',
        lastDrillSuccessAt: '2026-08-13T00:00:00Z',
        snapshotIds: ['u1', 'u2'],
      },
    ];
    const target = selectDrillTarget(candidates, new Date('2026-08-15T00:00:00Z'), () => 0);
    expect(target?.serverId).toBe('b'); // oldest lastDrillSuccessAt (2026-08-01)
  });

  it('a server that has NEVER drilled (null) outranks every server with a real (however old) timestamp', () => {
    const candidates: DrillServerCandidate[] = [
      {
        serverId: 'a',
        instance: 'sites',
        lastDrillSuccessAt: '2000-01-01T00:00:00Z',
        snapshotIds: ['s1', 's2'],
      },
      { serverId: 'b', instance: 'sites', lastDrillSuccessAt: null, snapshotIds: ['t1', 't2'] },
    ];
    const target = selectDrillTarget(candidates, new Date('2026-08-15T00:00:00Z'), () => 0);
    expect(target?.serverId).toBe('b');
  });

  it('deterministic rng picks a predictable, non-last snapshot', () => {
    const candidates: DrillServerCandidate[] = [
      {
        serverId: 'a',
        instance: 'sites',
        lastDrillSuccessAt: null,
        snapshotIds: ['oldest', 'mid', 'newest'],
      },
    ];
    // rng() = 0 -> index 0 of the pool [oldest, mid] (newest excluded) -> 'oldest'
    expect(selectDrillTarget(candidates, NOW(), () => 0)?.snapshotId).toBe('oldest');
    // rng() close to 1 -> last index of the pool -> 'mid' (still never 'newest')
    expect(selectDrillTarget(candidates, NOW(), () => 0.999)?.snapshotId).toBe('mid');
  });

  it('never selects the most recent snapshot when more than one exists, across the whole rng range', () => {
    const candidates: DrillServerCandidate[] = [
      {
        serverId: 'a',
        instance: 'sites',
        lastDrillSuccessAt: null,
        snapshotIds: ['s1', 's2', 's3', 'newest'],
      },
    ];
    for (const r of [0, 0.1, 0.25, 0.49, 0.5, 0.75, 0.99, 0.999999]) {
      expect(selectDrillTarget(candidates, NOW(), () => r)?.snapshotId).not.toBe('newest');
    }
  });

  it('a server with exactly one snapshot uses it even though it is technically "the most recent" — no other choice', () => {
    const candidates: DrillServerCandidate[] = [
      { serverId: 'a', instance: 'sites', lastDrillSuccessAt: null, snapshotIds: ['only-one'] },
    ];
    expect(selectDrillTarget(candidates, NOW(), () => 0)?.snapshotId).toBe('only-one');
    expect(selectDrillTarget(candidates, NOW(), () => 0.999)?.snapshotId).toBe('only-one');
  });

  it('a server with zero snapshots is not eligible at all', () => {
    const candidates: DrillServerCandidate[] = [
      { serverId: 'a', instance: 'sites', lastDrillSuccessAt: null, snapshotIds: [] },
      {
        serverId: 'b',
        instance: 'sites',
        lastDrillSuccessAt: '2000-01-01T00:00:00Z',
        snapshotIds: ['s1', 's2'],
      },
    ];
    expect(selectDrillTarget(candidates, NOW(), () => 0)?.serverId).toBe('b');
  });

  it('returns null when there is nothing eligible to drill', () => {
    const candidates: DrillServerCandidate[] = [
      { serverId: 'a', instance: 'sites', lastDrillSuccessAt: null, snapshotIds: [] },
    ];
    expect(selectDrillTarget(candidates, NOW(), () => 0)).toBeNull();
  });

  it('ties in lastDrillSuccessAt break deterministically by serverId, regardless of input order', () => {
    const same = '2026-08-01T00:00:00Z';
    const forward: DrillServerCandidate[] = [
      { serverId: 'a', instance: 'sites', lastDrillSuccessAt: same, snapshotIds: ['s1', 's2'] },
      { serverId: 'b', instance: 'sites', lastDrillSuccessAt: same, snapshotIds: ['t1', 't2'] },
    ];
    const reversed = [...forward].reverse();
    expect(selectDrillTarget(forward, NOW(), () => 0)?.serverId).toBe('a');
    expect(selectDrillTarget(reversed, NOW(), () => 0)?.serverId).toBe('a');
  });
});

describe('listDrillCandidates', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
  });

  const snapshotsJson = (ids: string[]) =>
    JSON.stringify(ids.map((id, i) => ({ id, time: `2026-08-0${i + 1}T00:00:00Z` })));

  it('строит кандидата на КАЖДЫЙ СЛОЙ настроенного сервера, с тегом слоя в листинге', async () => {
    seedServer(db, 'srv-local', true);
    seedServer(db, 'srv-remote', false);
    seedServer(db, 'srv-unconfigured', false);
    configureServer(db, 'srv-local');
    configureServer(db, 'srv-remote');

    db.insert(restoreDrills)
      .values({ target: 'platform', runAt: '2026-08-01T00:00:00Z', ok: true })
      .run();

    const { executor, calls } = fakeExecutor([
      { stdout: snapshotsJson(['snap-a1', 'snap-a2']), stderr: '', exitCode: 0 }, // local/platform
      { stdout: snapshotsJson(['snap-s1']), stderr: '', exitCode: 0 }, // local/sites
      { stdout: snapshotsJson(['snap-b1']), stderr: '', exitCode: 0 }, // remote/sites
    ]);

    const candidates = await listDrillCandidates(db, { executor });

    // Локальный сервер несёт ДВА слоя — и два кандидата (аудит 2026-08-17):
    // раньше кандидат был один на сервер, drill снимка sites закрывал
    // свежесть платформы, и слой мог годами не проверяться восстановлением.
    expect(candidates).toHaveLength(3); // srv-unconfigured excluded entirely
    const byKey = new Map(candidates.map((c) => [`${c.serverId}/${c.instance}`, c]));

    const localPlatform = byKey.get('srv-local/platform')!;
    expect(localPlatform.snapshotIds).toEqual(['snap-a1', 'snap-a2']);
    expect(localPlatform.lastDrillSuccessAt).toBe('2026-08-01T00:00:00Z');

    const localSites = byKey.get('srv-local/sites')!;
    expect(localSites.snapshotIds).toEqual(['snap-s1']);
    // drill платформы НЕ закрывает свежесть слоя sites того же сервера.
    expect(localSites.lastDrillSuccessAt).toBeNull();

    const remote = byKey.get('srv-remote/sites')!;
    expect(remote.snapshotIds).toEqual(['snap-b1']);
    expect(remote.lastDrillSuccessAt).toBeNull();

    expect(calls).toHaveLength(3);
    expect(calls.every((c) => c.args.includes('--no-lock'))).toBe(true);
    // Каждый листинг — со своим тегом слоя.
    expect(calls[0]!.args).toContain('instance:platform');
    expect(calls[1]!.args).toContain('instance:sites');
    expect(calls[2]!.args).toContain('instance:sites');
  });

  it('a server whose restic listing fails ends up with empty snapshotIds instead of throwing', async () => {
    seedServer(db, 'srv-1', true);
    configureServer(db, 'srv-1');
    const { executor } = fakeExecutor([
      { stdout: '', stderr: 'unable to open repository', exitCode: 1 },
    ]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const candidates = await listDrillCandidates(db, { executor });

    // Локальный сервер = два слоя-кандидата; листинги упали у обоих.
    expect(candidates).toHaveLength(2);
    expect(candidates.every((c) => c.snapshotIds.length === 0)).toBe(true);
    warn.mockRestore();
  });

  it('returns an empty list when no server is configured, without calling restic at all', async () => {
    seedServer(db, 'srv-1', true);
    const { executor, calls } = fakeExecutor([]);
    expect(await listDrillCandidates(db, { executor })).toEqual([]);
    expect(calls).toHaveLength(0);
  });
});

describe('runDrill', () => {
  let db: DbClient;
  let restoreRoot: string;

  beforeEach(() => {
    db = makeDb();
    restoreRoot = mkdtempSync(join(tmpdir(), 'fd-drill-unit-'));
    process.env.FD_BACKUP_RESTORE_ROOT = restoreRoot;
  });

  afterEach(() => {
    rmSync(restoreRoot, { recursive: true, force: true });
    delete process.env.FD_BACKUP_RESTORE_ROOT;
  });

  it('throws for an unknown server id (caller bug, mirrors runPrune)', async () => {
    await expect(
      runDrill(
        { db, executor: fakeExecutor().executor },
        { serverId: 'nope', instance: 'sites', snapshotId: 'abc123' },
      ),
    ).rejects.toThrow(/Server nope not found/);
  });

  it('skips restic entirely and does NOT write a restore_drills row when the server is not configured', async () => {
    seedServer(db, 'srv-1');
    const { executor, calls } = fakeExecutor();

    const result = await runDrill(
      { db, executor, now: NOW },
      { serverId: 'srv-1', instance: 'sites', snapshotId: 'abc123' },
    );

    expect(result.ok).toBe(false);
    expect(result.stageFailed).toBe('not_configured');
    expect(calls).toHaveLength(0);
    expect(db.select().from(restoreDrills).all()).toHaveLength(0);
  });

  it('records a failed drill (ok=false, stage_failed set) when restic restore itself fails, and still cleans up scratch', async () => {
    seedServer(db, 'srv-1');
    configureServer(db, 'srv-1');
    const { executor, calls } = fakeExecutor([
      { stdout: '', stderr: 'Fatal: unable to open repository', exitCode: 1 },
    ]);

    const result = await runDrill(
      { db, executor, now: NOW },
      { serverId: 'srv-1', instance: 'sites', snapshotId: 'abc123' },
    );

    expect(result.ok).toBe(false);
    expect(result.stageFailed).toBe('restic_restore');
    expect(result.details).toMatch(/unable to open repository/);
    expect(typeof result.rtoSeconds).toBe('number');
    expect(result.rtoSeconds).toBeGreaterThanOrEqual(0);

    const rows = db.select().from(restoreDrills).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      target: 'srv-1',
      snapshotId: 'abc123',
      ok: false,
      stageFailed: 'restic_restore',
    });

    // Restore call args: snapshot id, --target <scratch under our override root>, retry-lock.
    expect(calls[0]!.args[0]).toBe('restore');
    expect(calls[0]!.args[1]).toBe('abc123');
    expect(calls[0]!.args).toContain('--retry-lock=10m');
    // §6.17: сужение — часть контракта вызова, а не оптимизация. Без него
    // дрилл каждую ночь клал бы РАСШИФРОВАННОЕ дерево всех сайтов сервера на
    // диск панели ради проверки нескольких файлов баз.
    const includeIdx = calls[0]!.args.indexOf('--include');
    expect(includeIdx).toBeGreaterThan(-1);
    expect(calls[0]!.args[includeIdx + 1]).toBe('/var/lib/frostdeploy-backup/staging');
    const targetIdx = calls[0]!.args.indexOf('--target');
    const scratchDir = calls[0]!.args[targetIdx + 1]!;
    expect(scratchDir.startsWith(restoreRoot)).toBe(true);

    // Scratch cleaned up: nothing left under our override root.
    expect(readdirSync(restoreRoot)).toHaveLength(0);
  });

  /**
   * §6.17: до миграции 0033 пара (сервер, слой) опознавалась ОДНОЙ свободной
   * строкой `target`, и оба локальных сервера писали в неё `'platform'`. Дрилл
   * одного читался как подтверждение восстановимости другого — слой, который
   * не восстанавливали никогда, показывался зелёным.
   */
  it('дрилл ОДНОГО локального сервера не засчитывается ВТОРОМУ', () => {
    seedServer(db, 'panel-a', true);
    seedServer(db, 'panel-b', true);
    // Ровно то, что теперь пишет runDrill: легаси-метка + явная пара.
    db.insert(restoreDrills)
      .values({
        target: 'platform',
        serverId: 'panel-a',
        instance: 'platform',
        runAt: '2026-09-01T05:00:00Z',
        ok: true,
      })
      .run();

    expect(lastSuccessfulDrillAt(db, 'panel-a', 'platform')).toBe('2026-09-01T05:00:00Z');
    // До §6.17 здесь было бы то же самое время: метка одна на обоих.
    expect(lastSuccessfulDrillAt(db, 'panel-b', 'platform')).toBeNull();
  });

  it('runDrill пишет пару (сервер, слой) рядом с легаси-меткой', async () => {
    seedServer(db, 'srv-1');
    configureServer(db, 'srv-1');
    const { executor } = fakeExecutor([{ stdout: '', stderr: '', exitCode: 0 }]);

    await runDrill(
      { db, executor, now: NOW },
      { serverId: 'srv-1', instance: 'sites', snapshotId: 'good1' },
    );

    const row = db.select().from(restoreDrills).all()[0]!;
    expect(row.serverId).toBe('srv-1');
    expect(row.instance).toBe('sites');
    // Легаси-метка остаётся: её читает пред-волновая панель после отката.
    expect(row.target).toBe('srv-1');
  });

  /**
   * Легаси-ветка: строка старше миграции знает о себе только старую метку.
   * Читать её всё же лучше, чем объявить историю дриллов несуществующей и
   * разбудить `restore_drill_stale` на каждом сервере парка сразу после
   * обновления.
   */
  it('читает строку старше миграции — по её легаси-метке', () => {
    seedServer(db, 'panel-a', true);
    db.insert(restoreDrills)
      .values({ target: 'platform', runAt: '2026-09-01T05:00:00Z', ok: true })
      .run();
    expect(lastSuccessfulDrillAt(db, 'panel-a', 'platform')).toBe('2026-09-01T05:00:00Z');
  });

  it('platform-scope drills record target="platform", not the server id', async () => {
    seedServer(db, 'panel-host', true);
    configureServer(db, 'panel-host');
    const { executor } = fakeExecutor([{ stdout: '', stderr: 'boom', exitCode: 1 }]);

    await runDrill(
      { db, executor, now: NOW },
      { serverId: 'panel-host', instance: 'platform', snapshotId: 'p1' },
    );

    const rows = db.select().from(restoreDrills).all();
    expect(rows[0]?.target).toBe('platform');
  });

  it('succeeds (ok=true) when restore reports success and there is nothing to validate, and cleans up scratch', async () => {
    seedServer(db, 'srv-1');
    configureServer(db, 'srv-1');
    const { executor } = fakeExecutor([{ stdout: '', stderr: '', exitCode: 0 }]);

    const result = await runDrill(
      { db, executor, now: NOW },
      { serverId: 'srv-1', instance: 'sites', snapshotId: 'good1' },
    );

    expect(result.ok).toBe(true);
    expect(result.stageFailed).toBeNull();
    const rows = db.select().from(restoreDrills).all();
    expect(rows[0]).toMatchObject({ ok: true, stageFailed: null, snapshotId: 'good1' });
    expect(readdirSync(restoreRoot)).toHaveLength(0);
  });

  describe('crash recovery: orphaned scratch left behind by a killed panel process', () => {
    it('sweepOrphanedScratch removes every drill-* directory under root, but leaves unrelated content alone', () => {
      mkdirSync(restoreRoot, { recursive: true });
      const orphan = join(restoreRoot, 'drill-abandoned123');
      mkdirSync(orphan, { recursive: true });
      // What would actually be sitting in there: an unencrypted restored
      // client database — the whole reason this must not linger.
      writeFileSync(join(orphan, 'data.db'), 'not really sqlite, just content to sweep');

      const unrelated = join(restoreRoot, 'not-a-drill-dir');
      mkdirSync(unrelated, { recursive: true });
      writeFileSync(join(unrelated, 'keep-me.txt'), 'unrelated content');

      sweepOrphanedScratch(restoreRoot);

      expect(existsSync(orphan)).toBe(false);
      expect(existsSync(unrelated)).toBe(true);
    });

    it('is a no-op (does not throw) when the root does not exist yet', () => {
      const neverCreated = join(restoreRoot, 'does-not-exist');
      expect(() => sweepOrphanedScratch(neverCreated)).not.toThrow();
    });

    it('runDrill sweeps a pre-existing orphaned scratch dir at the start of the run, before creating its own', async () => {
      seedServer(db, 'srv-1');
      configureServer(db, 'srv-1');

      // Simulate crash debris from a PREVIOUS, killed drill: a leftover
      // scratch dir with unencrypted-looking content, never cleaned by that
      // run's own (never-reached) finally.
      mkdirSync(restoreRoot, { recursive: true });
      const orphan = join(restoreRoot, 'drill-from-a-killed-run');
      mkdirSync(orphan, { recursive: true });
      writeFileSync(join(orphan, 'client-data.db'), 'leftover unencrypted bytes');
      expect(existsSync(orphan)).toBe(true); // sanity: orphan really is there before the drill runs

      const { executor } = fakeExecutor([{ stdout: '', stderr: '', exitCode: 0 }]);
      const result = await runDrill(
        { db, executor, now: NOW },
        { serverId: 'srv-1', instance: 'sites', snapshotId: 'good1' },
      );

      expect(result.ok).toBe(true);
      // The orphan is gone, AND this run's own (successful) scratch was also
      // cleaned up by its own finally — nothing at all left under root.
      expect(existsSync(orphan)).toBe(false);
      expect(readdirSync(restoreRoot)).toHaveLength(0);
    });
  });

  describe('concurrency guard: a second runDrill while one is in flight', () => {
    it('refuses the second call outright (no sweep, no scratch, no restic call) while the first is still restoring; the first still completes and writes its row; a third call after that succeeds', async () => {
      seedServer(db, 'srv-1');
      configureServer(db, 'srv-1');
      const { executor, calls, resolveExec } = deferredExecutor();

      // NOT awaited: this runs synchronously up to (and including) the
      // `await executor.exec(...)` inside runDrillOnce, at which point it
      // yields — by then drillInFlight is already true, the sweep already
      // ran, and this drill's OWN scratch already exists on disk.
      const first = runDrill(
        { db, executor, now: NOW },
        { serverId: 'srv-1', instance: 'sites', snapshotId: 'first-snap' },
      );

      // Second call, made while the first is still "mid-restore" — must be
      // refused immediately, without touching the filesystem at all.
      const second = await runDrill(
        { db, executor, now: NOW },
        { serverId: 'srv-1', instance: 'sites', snapshotId: 'second-snap' },
      );
      expect(second).toEqual({
        ok: false,
        rtoSeconds: 0,
        stageFailed: 'already_in_progress',
        details: 'a restore drill is already running in this process',
      });
      // Only ONE exec call happened so far — the first drill's restore.
      // The second call never reached restic at all.
      expect(calls).toHaveLength(1);

      // The first drill's own scratch directory must still be there,
      // untouched by the refused second call.
      const targetIdx = calls[0]!.args.indexOf('--target');
      const firstScratchDir = calls[0]!.args[targetIdx + 1]!;
      expect(existsSync(firstScratchDir)).toBe(true);

      // Let the first drill's restic restore finish.
      resolveExec({ stdout: '', stderr: '', exitCode: 0 });
      const firstResult = await first;
      expect(firstResult.ok).toBe(true);

      // Only the first drill wrote a restore_drills row — the refused
      // second call made no attempt, so it has nothing to record.
      const rows = db.select().from(restoreDrills).all();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.snapshotId).toBe('first-snap');

      // The first drill's own finally cleaned up after itself.
      expect(existsSync(firstScratchDir)).toBe(false);

      // Guard released once the first call finished — a third call now
      // succeeds normally.
      const { executor: executor3 } = fakeExecutor([{ stdout: '', stderr: '', exitCode: 0 }]);
      const third = await runDrill(
        { db, executor: executor3, now: NOW },
        { serverId: 'srv-1', instance: 'sites', snapshotId: 'third-snap' },
      );
      expect(third.ok).toBe(true);
      expect(db.select().from(restoreDrills).all()).toHaveLength(2);
    });
  });

  describe('credential redaction in restic output (AUDIT C-4 discipline, mirrors backup-prune.test.ts)', () => {
    const ACCESS_KEY = 'AKIAEXAMPLE';
    const SECRET_KEY = 'super-secret-key-value';

    it('masks the S3 access/secret key when restic restore fails and echoes them in stderr', async () => {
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

      const result = await runDrill(
        { db, executor, now: NOW },
        { serverId: 'srv-1', instance: 'sites', snapshotId: 'abc123' },
      );

      expect(result.details).not.toContain(ACCESS_KEY);
      expect(result.details).not.toContain(SECRET_KEY);
      expect(result.details).toMatch(/\*\*\*/);

      const logged = errSpy.mock.calls.map((c) => String(c[0]) + String(c[1] ?? '')).join('\n');
      expect(logged).not.toContain(ACCESS_KEY);
      expect(logged).not.toContain(SECRET_KEY);

      const rows = db.select().from(restoreDrills).all();
      expect(rows[0]?.details).not.toContain(ACCESS_KEY);
      expect(rows[0]?.details).not.toContain(SECRET_KEY);
      errSpy.mockRestore();
    });
  });
});

describe('runCheck', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
  });

  it('throws for an unknown server id', async () => {
    await expect(
      runCheck({ db, executor: fakeExecutor().executor }, { serverId: 'nope', instance: 'sites' }),
    ).rejects.toThrow(/Server nope not found/);
  });

  it('skips restic entirely when the server is not configured', async () => {
    seedServer(db, 'srv-1');
    const { executor, calls } = fakeExecutor();
    const result = await runCheck({ db, executor }, { serverId: 'srv-1', instance: 'sites' });
    expect(result.ok).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('runs restic check with the deterministic 1/7 subset form, not a percentage', async () => {
    seedServer(db, 'srv-1');
    configureServer(db, 'srv-1');
    const { executor, calls } = fakeExecutor([{ stdout: '', stderr: '', exitCode: 0 }]);

    const result = await runCheck({ db, executor }, { serverId: 'srv-1', instance: 'sites' });

    expect(result.ok).toBe(true);
    expect(CHECK_READ_DATA_SUBSET).toBe('1/7');
    expect(calls[0]!.args).toEqual(['check', '--read-data-subset=1/7', '--retry-lock=10m']);
  });

  it('is non-fatal and returns ok=false with a redacted error when restic check fails', async () => {
    seedServer(db, 'srv-1');
    configureServer(db, 'srv-1');
    const ACCESS_KEY = 'AKIAEXAMPLE';
    const { executor } = fakeExecutor([
      { stdout: '', stderr: `pack error, key=${ACCESS_KEY}`, exitCode: 1 },
    ]);

    const result = await runCheck({ db, executor }, { serverId: 'srv-1', instance: 'sites' });

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/pack error/);
    expect(result.error).not.toContain(ACCESS_KEY);
  });
});

/**
 * §6.7: до `latest_row_ts` единственной «проверкой свежести» дрилла был допуск
 * по `skew_seconds` — а это T1−T0 внутри одного снятия, то есть проверка
 * ВНУТРЕННЕЙ КОНСИСТЕНТНОСТИ, одинаково зелёная и для сегодняшней базы, и для
 * копии, застрявшей на позапрошлом году (класс BKP-F9: снимок был, был зелёным
 * и не содержал актуальных данных).
 *
 * Сравнение внутреннее — две отметки САМОГО снимка, — а не с `now`: дрилл
 * нарочно берёт случайный, заведомо не последний снимок, и «сколько ему дней»
 * о его качестве не говорит ничего.
 */
describe('checkManifestFreshness (§6.7)', () => {
  const at = (iso: string) => ({ manifest_version: 2, snapshot_at: iso });

  it('молчит, когда данные почти ровесники снимка', () => {
    expect(
      checkManifestFreshness({
        ...at('2026-09-03T02:30:00.000Z'),
        consistency: { latest_row_ts: '2026-09-03T02:29:00.000Z' },
      }),
    ).toBeNull();
  });

  it('ловит снимок, в котором нет ни одной свежей строки', () => {
    const verdict = checkManifestFreshness({
      ...at('2026-09-03T02:30:00.000Z'),
      consistency: { latest_row_ts: '2026-08-20T02:30:00.000Z' },
    });
    expect(verdict).toMatch(/нет ни одной строки свежее/);
    // Отказ обязан называть, ЧТО это значит: снят не тот файл.
    expect(verdict).toMatch(/снят не тот файл/);
  });

  it('ловит строки ИЗ БУДУЩЕГО относительно самого снимка — уехавшие часы', () => {
    expect(
      checkManifestFreshness({
        ...at('2026-09-03T02:30:00.000Z'),
        consistency: { latest_row_ts: '2026-09-04T02:30:00.000Z' },
      }),
    ).toMatch(/ИЗ БУДУЩЕГО/);
  });

  it('манифест версии 1 не проверяется: он о свежести не знал вовсе', () => {
    expect(
      checkManifestFreshness({
        manifest_version: 1,
        snapshot_at: '2026-09-03T02:30:00.000Z',
        consistency: { latest_row_ts: '2020-01-01T00:00:00.000Z' },
      }),
    ).toBeNull();
  });

  it('null в поле — «датировать было нечего», а не провал', () => {
    expect(
      checkManifestFreshness({
        ...at('2026-09-03T02:30:00.000Z'),
        consistency: { latest_row_ts: null },
      }),
    ).toBeNull();
  });
});
