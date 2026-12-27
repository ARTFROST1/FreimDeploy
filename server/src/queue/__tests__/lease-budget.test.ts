import { describe, it, expect, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import * as schema from '@fd/db';
import { servers, jobs } from '@fd/db';
import type { DbClient } from '@fd/db';
import { claimNextJob, maxLeaseMsFor, startWorker, DEFAULT_MAX_LEASE_MS } from '../job-queue.js';
import { RESTORE_TIMEOUT_MS, APPLY_TIMEOUT_MS } from '../../services/backup-restore.js';

/**
 * §6.17: потолок продления лиза был ОДИН на все типы джобов (45 минут), а
 * бюджет гранулярного восстановления — 60 минут на `restic restore` плюс
 * 30 минут на хелпер `fd-restore-apply`. На большом дереве сердцебиение
 * умолкало посреди работы, лиз протухал, `sweepExpiredJobs` уводил джоб в
 * `failed` — и снимал эксклюзивность сервера, которую держит `claimNextJob`.
 * Деплой в тот же каталог поехал бы ПАРАЛЛЕЛЬНО с идущим восстановлением,
 * которое продолжает писать в `shared/`.
 */

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');

function createTestDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  db.insert(servers).values({ id: 'srv1', name: 'srv1', host: '127.0.0.1', isLocal: true }).run();
  return db;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('потолок лиза зависит от типа джоба', () => {
  it('потолок restore перекрывает СУММУ его собственных таймаутов', () => {
    // Инвариант, ради которого функция вообще существует: сердцебиение обязано
    // пережить самый длинный законный прогон. Тест намеренно читает бюджеты из
    // самого backup-restore.ts — поднимут там таймаут, и здесь станет красно.
    expect(maxLeaseMsFor('restore')).toBeGreaterThan(RESTORE_TIMEOUT_MS + APPLY_TIMEOUT_MS);
  });

  it('остальные типы остаются на прежнем общем потолке', () => {
    for (const type of ['deploy', 'rollback', 'server_check', 'cleanup', 'backup'] as const) {
      expect(maxLeaseMsFor(type)).toBe(DEFAULT_MAX_LEASE_MS);
    }
  });

  it('воркер продлевает лиз restore и через 50 минут после старта', async () => {
    vi.useFakeTimers();
    const db = createTestDb();
    const jobId = db
      .insert(jobs)
      .values({ type: 'restore', serverId: 'srv1', payload: '{}', status: 'queued' })
      .returning({ id: jobs.id })
      .get().id;

    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const worker = startWorker(db, { restore: () => gate });

    await vi.advanceTimersByTimeAsync(50 * 60_000);

    const row = db.select().from(jobs).where(eq(jobs.id, jobId)).get()!;
    expect(row.status).toBe('running');
    expect(new Date(row.leaseExpiresAt!).getTime()).toBeGreaterThan(Date.now());

    release();
    await vi.advanceTimersByTimeAsync(100);
    await worker.stop();
  });

  it('деплой на том же месте лиз теряет — общий потолок не изменился', async () => {
    vi.useFakeTimers();
    const db = createTestDb();
    const jobId = db
      .insert(jobs)
      .values({ type: 'deploy', serverId: 'srv1', payload: '{}', status: 'queued' })
      .returning({ id: jobs.id })
      .get().id;

    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const worker = startWorker(db, { deploy: () => gate });

    await vi.advanceTimersByTimeAsync(50 * 60_000);

    const row = db.select().from(jobs).where(eq(jobs.id, jobId)).get()!;
    expect(row.status).toBe('failed');

    release();
    await vi.advanceTimersByTimeAsync(100);
    await worker.stop();
  });

  it('пока restore держит лиз, второй джоб того же сервера не забирается', async () => {
    vi.useFakeTimers();
    const db = createTestDb();
    db.insert(jobs)
      .values({ type: 'restore', serverId: 'srv1', payload: '{}', status: 'queued' })
      .run();

    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const worker = startWorker(db, { restore: () => gate });
    await vi.advanceTimersByTimeAsync(50 * 60_000);

    // Деплой, поставленный на тот же сервер посреди восстановления, обязан
    // ждать: эксклюзивность сервера держится именно живым лизом.
    db.insert(jobs)
      .values({ type: 'deploy', serverId: 'srv1', payload: '{}', status: 'queued' })
      .run();
    expect(claimNextJob(db)).toBeNull();

    release();
    await vi.advanceTimersByTimeAsync(100);
    await worker.stop();
  });
});
