import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { rmSync, mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createDb, runMigrations } from '../client';
import { deployments } from '../schema';

/**
 * §8.4. Демо-данные обязаны быть НЕОТЛИЧИМЫ по форме от боевых.
 *
 * `deployments.started_at`/`finished_at` пишет пайплайн как полный ISO с `T`
 * (`new Date().toISOString()`), а seed писал их же в человекочитаемом виде
 * `YYYY-MM-DD HH:MM:SS`. Формат — не косметика: `env-stale.ts` спрашивает у
 * SQLite `max(coalesce(started_at, finished_at))`, а `max()` над TEXT
 * сравнивает ЛЕКСИКОГРАФИЧЕСКИ. Пробел (0x20) сортируется раньше `T` (0x54),
 * поэтому в базе, где смешались seed-строки и настоящие, максимум мог достаться
 * seed-строке — и «изменился ли env с последнего успешного деплоя» отвечалось
 * по чужой, более старой дате.
 *
 * Тест гоняет НАСТОЯЩИЙ скрипт (а не копию его выражения): единственный способ
 * поймать возврат `.replace('T', ' ')` в файл, который в остальном никем не
 * импортируется.
 */
const SEED = resolve(import.meta.dirname, '../seed.ts');
const TSX = resolve(import.meta.dirname, '../../../../node_modules/.bin/tsx');

let tmp: string;
let dbPath: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'fd-seed-'));
  dbPath = join(tmp, 'data.db');
  const ctx = createDb(dbPath);
  runMigrations(ctx.db);
  ctx.sqlite.close();
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe('packages/db seed', () => {
  // Собственный бюджет, а не дефолтные 5 с vitest: тест поднимает `tsx`
  // ОТДЕЛЬНЫМ ПРОЦЕССОМ, и на холодном старте под параллельной нагрузкой
  // воркспейса один только запуск рантайма не укладывается в пять секунд.
  // Расхождение было прямо в этом файле: `execFileSync` ниже даёт себе
  // `timeout: 60_000`, то есть автор осознанно разрешил долгий спавн — и не
  // сказал об этом vitest, отчего тест падал по чужому, вдвенадцатеро более
  // жёсткому таймауту. На флак жаловались агенты трёх волн подряд, каждый раз
  // списывая на нагрузку; нагрузка была спусковым крючком, а не причиной.
  it('пишет timestamps в том же ISO-формате, что и пайплайн (§8.4)', { timeout: 60_000 }, () => {
    // tsx ставится в корневой node_modules воркспейса; без него тест соврал бы
    // «зелено», просто не запустив seed.
    expect(existsSync(TSX)).toBe(true);
    execFileSync(TSX, [SEED], {
      env: { ...process.env, DATABASE_PATH: dbPath },
      encoding: 'utf8',
      timeout: 60_000,
    });

    const ctx = createDb(dbPath);
    try {
      const rows = ctx.db.select().from(deployments).all();
      expect(rows.length).toBeGreaterThan(0);
      const stamps = rows.flatMap((r) => [r.startedAt, r.finishedAt].filter(Boolean) as string[]);
      expect(stamps.length).toBeGreaterThan(0);
      for (const ts of stamps) {
        expect(ts).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
        // Та же проверка с другой стороны: строка обязана быть той, что
        // выигрывает лексикографический max() у формы с пробелом.
        expect(ts.includes(' ')).toBe(false);
      }
    } finally {
      ctx.sqlite.close();
    }
  });
});
