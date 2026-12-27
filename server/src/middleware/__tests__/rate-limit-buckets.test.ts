/**
 * Task П6, review I3: which endpoints sit in the NARROW 5/60s bucket, and why
 * one of them needed a method-scoped wrapper to get there.
 *
 * Two halves, deliberately:
 *   1. `onlyForMethod` really is method-scoped (behaviour);
 *   2. `server/src/index.ts` actually wires the two П6 paths into that bucket
 *      (source assertion — importing index.ts would boot a server, open the
 *      real database and start every scheduler, so the wiring is checked the
 *      same way `backup-provisioning-wiring.test.ts` checks harden-host.sh).
 */
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRateLimit, onlyForMethod } from '../rate-limit.js';

const INDEX = readFileSync(resolve(import.meta.dirname, '../../index.ts'), 'utf8');

/** `app.use('<path>', …)` lines and the limiter written on each. */
const useLine = (path: string): string | undefined =>
  INDEX.split('\n').find((line) => line.includes(`app.use('${path}'`));

function appWithLimit(limit: number) {
  const app = new Hono();
  app.use('/api/projects/:id/database', onlyForMethod('DELETE', createRateLimit(limit, 60_000)));
  app.get('/api/projects/:id/database', (c) => c.json({ ok: true }));
  app.delete('/api/projects/:id/database', (c) => c.json({ ok: true }));
  return app;
}

const call = async (app: Hono, method: string): Promise<Response> =>
  await app.request('/api/projects/p1/database', { method });

describe('onlyForMethod', () => {
  it('throttles the named method', async () => {
    const app = appWithLimit(2);
    expect((await call(app, 'DELETE')).status).toBe(200);
    expect((await call(app, 'DELETE')).status).toBe(200);
    const third = await call(app, 'DELETE');
    expect(third.status).toBe(429);
    expect(third.headers.get('Retry-After')).toBeTruthy();
  });

  it('leaves every other method on the same path alone', async () => {
    // The GET is what the project page reads to draw the card; five a minute
    // would break the page in order to protect the DELETE.
    const app = appWithLimit(2);
    for (let i = 0; i < 20; i++) {
      expect((await call(app, 'GET')).status).toBe(200);
    }
    // …and the DELETE budget was not spent by those reads.
    expect((await call(app, 'DELETE')).status).toBe(200);
  });
});

describe('server/src/index.ts — the narrow bucket', () => {
  it('keeps the four pre-existing password oracles at 5/60s', () => {
    for (const path of [
      '/api/auth/login',
      '/api/settings/password',
      '/api/settings/totp/disable',
      '/api/backups/restore',
      '/api/backups/servers/:id/provision',
    ]) {
      expect(useLine(path), path).toContain('createRateLimit(5, 60_000)');
    }
  });

  it('puts DELETE /api/projects/:id/database in the same bucket, method-scoped', () => {
    // It re-verifies the caller's password before dropping a database — the
    // same oracle as its neighbours, and at the generic ceiling a stolen
    // session cookie could grind the password itself.
    const line = useLine('/api/projects/:id/database');
    expect(line).toContain("onlyForMethod('DELETE'");
    expect(line).toContain('createRateLimit(5, 60_000)');
  });

  it('ставит ротацию пароля базы (§3.17) в тот же узкий бакет', () => {
    // Она тоже сверяет пароль вызывающего — значит тоже оракул. Метод не
    // нужен: на этом пути живёт только POST.
    expect(useLine('/api/projects/:id/database/password')).toContain('createRateLimit(5, 60_000)');
  });

  it('gives the dump its own narrow bucket', () => {
    // Not an oracle — a cost: an SSH session, pg_dump with a 600s ceiling and
    // the whole archive in the panel's memory, per click.
    expect(useLine('/api/projects/:id/database/dump')).toContain('createRateLimit(5, 60_000)');
  });
});

/**
 * UI-F2. Общий потолок `/api/*` существует против АНОНИМНОГО перебора. Всё,
 * что опасно именно с сессией, разобрано по узким вёдрам выше — их
 * комментарии прямо говорят «не на общем». Для владельца с действующей
 * сессией общее ведро защиты не добавляет: он и так может всё, что панель
 * умеет.
 *
 * До 2026-09-06 потолок был 100/мин и ни с чем не сверялся, а панель
 * опрашивает свой же API. Они столкнулись: восемь проектов — 106 запросов в
 * минуту, и панель отвечала `429` сама себе (UI-F1). Опрос стал константным,
 * но у потолка по-прежнему не было запаса, потому что его никто не считал.
 */
describe('общий потолок /api/* оставляет запас собственной панели (UI-F2)', () => {
  function genericCeiling(): { max: number; windowMs: number } {
    const m = INDEX.match(/app\.use\('\/api\/\*',\s*createRateLimit\((\d+),\s*([\d_]+)\)\)/);
    if (!m) throw new Error('общее ведро /api/* не найдено');
    return { max: Number(m[1]!), windowMs: Number(m[2]!.replace(/_/g, '')) };
  }

  it('окно — минута, как у всех остальных вёдер', () => {
    expect(genericCeiling().windowMs).toBe(60_000);
  });

  /**
   * Штатный расход панели — 18 запросов в минуту (список раз в 5 с + метрики
   * раз в 10 с). Требуем кратный запас: владелец открывает панель в нескольких
   * вкладках, и ни одна из них не должна приближать его к отказу.
   */
  it('десяток вкладок панели помещается в потолок с запасом', () => {
    const PANEL_IDLE_PER_MIN = 18;
    const TABS = 10;
    expect(genericCeiling().max).toBeGreaterThanOrEqual(PANEL_IDLE_PER_MIN * TABS * 3);
  });

  /**
   * И обратная сторона: потолок не должен уехать в бесконечность — он всё ещё
   * обязан отсекать сканирование неаутентифицированным клиентом.
   */
  it('но остаётся потолком, а не отсутствием потолка', () => {
    expect(genericCeiling().max).toBeLessThanOrEqual(5_000);
  });

  it('узкие вёдра при этом не тронуты — они и есть настоящие ограничения', () => {
    for (const path of ['/api/auth/login', '/api/settings/password', '/api/backups/restore']) {
      expect(useLine(path), path).toContain('createRateLimit(5, 60_000)');
    }
  });
});
