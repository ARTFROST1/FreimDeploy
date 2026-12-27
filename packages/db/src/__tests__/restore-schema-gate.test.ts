import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createDb, runMigrations, checkRestoreSchema } from '../index';

/**
 * §6.5: гейт восстановления по версии схемы.
 *
 * `snapshot-manifest.ts` считает `migrations_head`/`user_version` в манифест с
 * этапа 2, но ни один путь восстановления их не читал. Не хватало ровно
 * проводки — и именно этот случай самый опасный: снимок с БОЛЕЕ НОВОЙ панели
 * проходит тройную валидацию идеально, drizzle к базе впереди журнала не
 * применяет НИЧЕГО и не жалуется, поэтому автооткат `index.ts` (он срабатывает
 * только на броске `runMigrations`) молчит. Панель поднимается на схеме из
 * будущего и падает на первом запросе к незнакомой колонке.
 */
let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'fd-schema-gate-'));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function migratedDb(name = 'candidate.db'): string {
  const path = join(tmp, name);
  const { db, sqlite } = createDb(path);
  runMigrations(db);
  sqlite.close();
  return path;
}

describe('checkRestoreSchema', () => {
  it('пропускает базу этой же версии', () => {
    const verdict = checkRestoreSchema(migratedDb());
    expect(verdict.ok).toBe(true);
  });

  it('пропускает базу БЕЗ истории миграций — это просто очень старый снимок', () => {
    const path = join(tmp, 'ancient.db');
    const conn = new Database(path);
    conn.exec('CREATE TABLE t (v TEXT)');
    conn.close();

    const verdict = checkRestoreSchema(path);
    expect(verdict).toEqual({ ok: true, head: null });
  });

  it('ОТКАЗЫВАЕТ базе из будущего — той самой, которую drizzle проходит молча', () => {
    const path = migratedDb();
    const conn = new Database(path);
    // Миграция, которой в этой сборке нет: ровно то, что увидит панель,
    // которой подсунули снимок с более новой версии.
    conn
      .prepare('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)')
      .run('hash-of-a-migration-this-panel-does-not-have', Date.now() + 60_000);
    conn.close();

    const verdict = checkRestoreSchema(path);
    expect(verdict.ok).toBe(false);
    if (verdict.ok) throw new Error('unreachable');
    expect(verdict.reason).toBe('ahead');
    // Текст обязан называть и причину, и что делать: этот отказ читает человек
    // посреди инцидента.
    expect(verdict.message).toMatch(/НОВЕЕ/);
    expect(verdict.message).toMatch(/Обновите панель/);
  });

  it('база ПОЗАДИ журнала проходит — её просто домигрируют', () => {
    const path = migratedDb();
    const conn = new Database(path);
    // Откатываем историю на одну запись назад: снимок со старой панели.
    conn.exec(
      'DELETE FROM __drizzle_migrations WHERE id = (SELECT id FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 1)',
    );
    conn.close();

    expect(checkRestoreSchema(path).ok).toBe(true);
  });

  it('нечитаемый файл — отказ, а не «наверное всё в порядке»', () => {
    const path = join(tmp, 'garbage.db');
    writeFileSync(path, 'not a database at all');
    const verdict = checkRestoreSchema(path);
    expect(verdict.ok).toBe(false);
    if (verdict.ok) throw new Error('unreachable');
    expect(verdict.reason).toBe('unreadable');
  });
});
