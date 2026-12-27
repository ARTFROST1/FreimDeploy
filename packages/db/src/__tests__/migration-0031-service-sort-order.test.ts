import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { createDb, runMigrations } from '../client';
import { services, serviceResolveOrder, projects, servers } from '../schema';

/**
 * `services.sort_order` — позиция сервиса в `services[]` файла
 * `frostdeploy.json`. Колонка нужна тем, кто файла не видит: конфиг Caddy
 * рендерится из строк БД, на каждом применении, для всех проектов сервера, и
 * до этой колонки он выбирал первичный сервис по `created_at` — то есть по
 * времени создания строки, а не по порядку, который объявил владелец.
 *
 * Два свойства миграции, на которых держится безопасность апгрейда парка:
 * дефолт `0` у всех уже существующих строк и тайбрейк `created_at`, `rowid`
 * после него — вместе они означают «до первого деплоя новой версии порядок не
 * изменился ни у кого».
 */
let tmp: string;
let ctx: ReturnType<typeof createDb>;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'fd-sort-order-'));
  ctx = createDb(join(tmp, 'data.db'));
  runMigrations(ctx.db);
});

afterEach(() => {
  ctx.sqlite.close();
  rmSync(tmp, { recursive: true, force: true });
});

function seedProject(id: string): void {
  ctx.db
    .insert(servers)
    .values({ id: `srv-${id}`, name: `srv-${id}`, host: '203.0.113.10', sshUser: 'root' })
    .run();
  ctx.db
    .insert(projects)
    .values({
      id,
      name: id,
      serverId: `srv-${id}`,
      repoUrl: `https://github.com/example/${id}`,
      baseDir: `/srv/frostdeploy/${id}`,
      kind: 'node',
      serviceName: `fd-${id}`,
    })
    .run();
}

function seedService(
  projectId: string,
  name: string,
  extra: Partial<typeof services.$inferInsert> = {},
): void {
  ctx.db
    .insert(services)
    .values({
      id: `${projectId}-${name}`,
      projectId,
      serverId: `srv-${projectId}`,
      name,
      runtime: 'node',
      role: 'web',
      startCmd: `node ${name}.js`,
      serviceName: `fd-${projectId}-${name}`,
      ...extra,
    })
    .run();
}

describe('миграция 0031 — services.sort_order', () => {
  it('существующая строка получает 0, а не NULL — колонка NOT NULL с дефолтом', () => {
    seedProject('shop');
    seedService('shop', 'web');

    const row = ctx.db.select().from(services).where(eq(services.name, 'web')).get();
    expect(row?.sortOrder).toBe(0);
  });

  it('порядок разрешения: сначала sort_order, затем created_at, затем rowid', () => {
    seedProject('insta');
    // Живой случай InstaSlider: строка web создана ПОЗЖЕ api, но в файле стоит
    // первой — и деплой записал ей sort_order 0.
    seedService('insta', 'api', { sortOrder: 1, createdAt: '2026-09-01 12:44:19' });
    seedService('insta', 'worker', {
      role: 'worker',
      sortOrder: 2,
      createdAt: '2026-09-01 12:44:19',
    });
    seedService('insta', 'web', { sortOrder: 0, createdAt: '2026-09-01 12:44:26' });

    const names = ctx.db
      .select()
      .from(services)
      .where(eq(services.projectId, 'insta'))
      .orderBy(...serviceResolveOrder)
      .all()
      .map((r) => r.name);
    expect(names).toEqual(['web', 'api', 'worker']);
  });

  it('строки с дефолтным 0 сортируются ровно как до миграции (created_at, rowid)', () => {
    seedProject('legacy');
    seedService('legacy', 'web', { createdAt: '2026-08-01 10:00:00' });
    seedService('legacy', 'api', { createdAt: '2026-08-02 10:00:00' });

    const names = ctx.db
      .select()
      .from(services)
      .where(eq(services.projectId, 'legacy'))
      .orderBy(...serviceResolveOrder)
      .all()
      .map((r) => r.name);
    expect(names).toEqual(['web', 'api']);
  });

  it('одинаковый created_at разводится по rowid, а не по индексу имени', () => {
    seedProject('tie');
    // Оба сервиса вставлены в одну секунду одним деплоем — по алфавиту 'api'
    // шёл бы первым, а вставлен он вторым.
    seedService('tie', 'web', { createdAt: '2026-09-01 12:00:00' });
    seedService('tie', 'api', { createdAt: '2026-09-01 12:00:00' });

    const names = ctx.db
      .select()
      .from(services)
      .where(eq(services.projectId, 'tie'))
      .orderBy(...serviceResolveOrder)
      .all()
      .map((r) => r.name);
    expect(names).toEqual(['web', 'api']);
  });
});
