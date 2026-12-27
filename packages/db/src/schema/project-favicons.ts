import { sqliteTable, text, integer, blob } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';
import { projects } from './projects';

/**
 * Скачанная фавиконка сайта проекта.
 *
 * Байты лежат в БД, а не файлом на диске, сознательно:
 *  - удаление проекта обязано уносить ассет, и каскад делает это
 *    ГАРАНТИРОВАННО — без строчки в deleteProject и без риска осиротевшего
 *    файла, если удаление упало на половине;
 *  - иконка автоматически попадает в бэкапы (они снимаются с БД);
 *  - нет путей → нет обхода путей и нет заботы о ProtectSystem=strict.
 * Иконка весит десятки килобайт, для SQLite это ничто.
 *
 * Строка на проект: `projectId` — первичный ключ, обновление перезаписывает.
 */
export const projectFavicons = sqliteTable('project_favicons', {
  projectId: text('project_id')
    .primaryKey()
    .references(() => projects.id, { onDelete: 'cascade' }),
  /** Сырые байты иконки как их отдал сайт — мы их не декодируем. */
  bytes: blob('bytes', { mode: 'buffer' }).notNull(),
  /** Из белого списка favicon-service; уходит в Content-Type при отдаче. */
  contentType: text('content_type').notNull(),
  /** Откуда взяли — для диагностики «почему иконка не та». */
  sourceUrl: text('source_url').notNull(),
  /** Слабый ETag отдачи; меняется вместе с байтами. */
  etag: text('etag').notNull(),
  byteSize: integer('byte_size').notNull(),
  fetchedAt: text('fetched_at')
    .notNull()
    .default(sql`(datetime('now'))`),
});
