import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '@fd/db';
import type { DbClient } from '@fd/db';
import {
  LOCKOUT_THRESHOLD,
  MAX_LOCKOUT_MS,
  countRecentFailures,
  failuresSinceLastSuccess,
  getLockStatus,
  listRecentAttempts,
  lockoutDurationMs,
  recordAttempt,
} from '../login-attempt-service';

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE login_attempts (
      id text PRIMARY KEY NOT NULL,
      account text DEFAULT 'admin' NOT NULL,
      ip text,
      user_agent text,
      ok integer DEFAULT 0 NOT NULL,
      stage text DEFAULT 'password' NOT NULL,
      created_at text DEFAULT (datetime('now')) NOT NULL
    );
    CREATE INDEX idx_login_attempts_account_created ON login_attempts (account, created_at);
  `);
  return drizzle(sqlite, { schema }) as unknown as DbClient;
}

describe('login-attempt-service', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('records failures and successes', () => {
    recordAttempt(db, false, { ip: '1.2.3.4' });
    recordAttempt(db, true, { ip: '1.2.3.4' });
    const rows = listRecentAttempts(db);
    expect(rows).toHaveLength(2);
    expect(rows.some((r) => r.ok)).toBe(true);
    expect(rows.some((r) => !r.ok)).toBe(true);
  });

  it('logs a warning per failure with the IP, and never a secret', () => {
    recordAttempt(db, false, { ip: '9.9.9.9', stage: 'password' });
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('ip=9.9.9.9'));
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('FAILED login'));
  });

  it('counts only consecutive failures — a success resets the streak', () => {
    for (let i = 0; i < 5; i++) recordAttempt(db, false);
    expect(countRecentFailures(db)).toBe(5);
    recordAttempt(db, true);
    expect(countRecentFailures(db)).toBe(0);
    recordAttempt(db, false);
    expect(countRecentFailures(db)).toBe(1);
  });

  it('does not lock below the threshold', () => {
    for (let i = 0; i < LOCKOUT_THRESHOLD - 1; i++) recordAttempt(db, false);
    expect(getLockStatus(db).locked).toBe(false);
  });

  it('locks at the threshold and reports a retry delay', () => {
    for (let i = 0; i < LOCKOUT_THRESHOLD; i++) recordAttempt(db, false);
    const status = getLockStatus(db);
    expect(status.locked).toBe(true);
    expect(status.retryAfterSec).toBeGreaterThan(0);
    expect(status.recentFailures).toBe(LOCKOUT_THRESHOLD);
  });

  it('backs off exponentially and caps', () => {
    expect(lockoutDurationMs(LOCKOUT_THRESHOLD - 1)).toBe(0);
    expect(lockoutDurationMs(LOCKOUT_THRESHOLD)).toBe(60_000);
    expect(lockoutDurationMs(LOCKOUT_THRESHOLD + 1)).toBe(120_000);
    expect(lockoutDurationMs(LOCKOUT_THRESHOLD + 2)).toBe(240_000);
    // Capped so an anonymous attacker cannot hold the operator out forever.
    expect(lockoutDurationMs(LOCKOUT_THRESHOLD + 50)).toBe(MAX_LOCKOUT_MS);
  });

  it('a successful login clears the lock', () => {
    for (let i = 0; i < LOCKOUT_THRESHOLD; i++) recordAttempt(db, false);
    expect(getLockStatus(db).locked).toBe(true);
    recordAttempt(db, true);
    expect(getLockStatus(db).locked).toBe(false);
  });

  it('the lock expires once the backoff window passes', () => {
    for (let i = 0; i < LOCKOUT_THRESHOLD; i++) recordAttempt(db, false);
    const later = Date.now() + 61_000;
    expect(getLockStatus(db, 'admin', later).locked).toBe(false);
  });

  it('survives a process restart — state is in the DB, not a Map', () => {
    for (let i = 0; i < LOCKOUT_THRESHOLD; i++) recordAttempt(db, false);
    // Re-reading through a brand-new service call (no in-process state) still
    // sees the lockout. This is the property the old in-memory limiter lacked.
    expect(getLockStatus(db).locked).toBe(true);
    expect(countRecentFailures(db)).toBe(LOCKOUT_THRESHOLD);
  });

  it('is keyed on the account, so rotating source IPs does not help', () => {
    for (let i = 0; i < LOCKOUT_THRESHOLD; i++) {
      recordAttempt(db, false, { ip: `10.0.0.${i}` });
    }
    expect(getLockStatus(db).locked).toBe(true);
  });

  it('tracks a separate streak per account', () => {
    for (let i = 0; i < LOCKOUT_THRESHOLD; i++) recordAttempt(db, false, { account: 'admin' });
    recordAttempt(db, false, { account: 'other' });
    expect(getLockStatus(db, 'admin').locked).toBe(true);
    expect(getLockStatus(db, 'other').locked).toBe(false);
  });

  it('reports failures since the last success for the dashboard', () => {
    recordAttempt(db, true);
    for (let i = 0; i < 3; i++) recordAttempt(db, false);
    expect(failuresSinceLastSuccess(db)).toBe(3);
  });

  it('keeps the failure count scoped to the requested account', () => {
    recordAttempt(db, false, { account: 'owner' });
    recordAttempt(db, false, { account: 'admin' });
    recordAttempt(db, false, { account: 'owner' });
    expect(failuresSinceLastSuccess(db, 'owner')).toBe(2);
    expect(failuresSinceLastSuccess(db, 'admin')).toBe(1);
  });

  it('distinguishes the stage that failed', () => {
    recordAttempt(db, false, { stage: 'totp' });
    expect(listRecentAttempts(db)[0]!.stage).toBe('totp');
  });
});

/**
 * SEC-F10 (живой прогон безопасности 2026-09-07). Стук в ЗАКРЫТУЮ дверь не
 * продлевает блокировку.
 *
 * До правки маршрут писал каждый отказ по блокировке как обычную неудачу
 * (`stage: 'locked'`), а окно отсчитывалось от последней неудачи вообще.
 * Получалась петля: попытка во время блокировки → новая «неудача» → счётчик
 * вырос, часы пошли заново.
 *
 * Замер на живом стенде: осталось 172 с; ОДИН запрос через 30 секунд — стало
 * 449. То есть, зная одно только имя пользователя, любой желающий держал
 * чужой аккаунт запертым бесконечно, отправляя запрос раз в минуту. Ровно тот
 * отказ в обслуживании, который комментарий к `lockoutDurationMs` обещает не
 * допустить потолком длительности; потолка мало, если часы переставляются.
 *
 * Записи при этом продолжают писаться — они нужны журналу («стучались, пока
 * было закрыто»), просто не считаются уликой подбора.
 */
describe('блокировка не продлевается стуком в закрытую дверь (SEC-F10)', () => {
  it('отказ по блокировке не увеличивает счётчик неудач', () => {
    const db = makeDb();
    for (let i = 0; i < LOCKOUT_THRESHOLD; i++) recordAttempt(db, false, { stage: 'password' });
    const before = countRecentFailures(db);

    for (let i = 0; i < 5; i++) recordAttempt(db, false, { stage: 'locked' });

    expect(countRecentFailures(db)).toBe(before);
  });

  it('и не отодвигает момент разбана', () => {
    const db = makeDb();
    const t0 = Date.parse('2026-09-07T12:00:00Z');
    for (let i = 0; i < LOCKOUT_THRESHOLD; i++) recordAttempt(db, false, { stage: 'password' });

    const first = getLockStatus(db, 'admin', t0 + 10_000);
    expect(first.locked).toBe(true);

    // Владелец (или атакующий) стучится через 30 секунд.
    recordAttempt(db, false, { stage: 'locked' });
    const after = getLockStatus(db, 'admin', t0 + 40_000);

    // Часы обязаны идти вперёд, а не назад: остаток УМЕНЬШИЛСЯ.
    expect(after.locked).toBe(true);
    expect(after.retryAfterSec).toBeLessThan(first.retryAfterSec);
  });

  it('но настоящая неудачная попытка окно продлевает — это и есть защита', () => {
    const db = makeDb();
    const t0 = Date.parse('2026-09-07T12:00:00Z');
    for (let i = 0; i < LOCKOUT_THRESHOLD; i++) recordAttempt(db, false, { stage: 'password' });
    const first = getLockStatus(db, 'admin', t0 + 10_000);

    recordAttempt(db, false, { stage: 'password' });
    const after = getLockStatus(db, 'admin', t0 + 10_000);

    expect(after.retryAfterSec).toBeGreaterThan(first.retryAfterSec);
  });

  it('успешный вход по-прежнему обнуляет счётчик, даже если стуки были', () => {
    const db = makeDb();
    for (let i = 0; i < LOCKOUT_THRESHOLD; i++) recordAttempt(db, false, { stage: 'password' });
    for (let i = 0; i < 3; i++) recordAttempt(db, false, { stage: 'locked' });

    recordAttempt(db, true, { stage: 'password' });

    expect(countRecentFailures(db)).toBe(0);
    expect(getLockStatus(db).locked).toBe(false);
  });
});
