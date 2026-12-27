import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, runMigrations } from '../client';
import { projects, projectFavicons, servers } from '../schema';
import { eq } from 'drizzle-orm';

/**
 * Хранение фавиконки — BLOB в БД, и весь смысл этого выбора в том, что
 * удаление проекта уносит ассет КАСКАДОМ, без строчки в deleteProject.
 * Каскад в SQLite работает только при `PRAGMA foreign_keys = ON`
 * (client.ts), а по умолчанию он выключен — поэтому проверяем на живой БД,
 * а не на словах.
 */

let tmp: string;
let ctx: ReturnType<typeof createDb>;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'fd-favicon-'));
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
      kind: 'static',
      serviceName: `fd-${id}`,
    })
    .run();
}

function seedFavicon(projectId: string): void {
  ctx.db
    .insert(projectFavicons)
    .values({
      projectId,
      bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      contentType: 'image/png',
      sourceUrl: `https://${projectId}.example.com/favicon.png`,
      etag: 'abc123',
      byteSize: 4,
    })
    .run();
}

describe('миграция 0030 — project_favicons', () => {
  it('хранит и отдаёт байты как Buffer', () => {
    seedProject('shop');
    seedFavicon('shop');

    const row = ctx.db
      .select()
      .from(projectFavicons)
      .where(eq(projectFavicons.projectId, 'shop'))
      .get();

    expect(row).toBeDefined();
    expect(Buffer.isBuffer(row!.bytes)).toBe(true);
    expect([...row!.bytes]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect(row!.contentType).toBe('image/png');
    expect(row!.fetchedAt).toBeTruthy();
  });

  it('удаление проекта уносит фавиконку каскадом', () => {
    seedProject('shop');
    seedFavicon('shop');
    expect(ctx.db.select().from(projectFavicons).all()).toHaveLength(1);

    ctx.db.delete(projects).where(eq(projects.id, 'shop')).run();

    expect(ctx.db.select().from(projectFavicons).all()).toHaveLength(0);
  });

  it('не даёт завести фавиконку без проекта — осиротевших строк не будет', () => {
    expect(() => seedFavicon('нет-такого-проекта')).toThrow();
  });

  it('одна строка на проект: повторная запись перезаписывает', () => {
    seedProject('shop');
    seedFavicon('shop');

    ctx.db
      .insert(projectFavicons)
      .values({
        projectId: 'shop',
        bytes: Buffer.from([1, 2]),
        contentType: 'image/svg+xml',
        sourceUrl: 'https://shop.example.com/icon.svg',
        etag: 'zzz',
        byteSize: 2,
      })
      .onConflictDoUpdate({
        target: projectFavicons.projectId,
        set: {
          bytes: Buffer.from([1, 2]),
          contentType: 'image/svg+xml',
          sourceUrl: 'https://shop.example.com/icon.svg',
          etag: 'zzz',
          byteSize: 2,
        },
      })
      .run();

    const rows = ctx.db.select().from(projectFavicons).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.contentType).toBe('image/svg+xml');
  });
});
