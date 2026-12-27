import { sqliteTable, text, integer, blob } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';
import { projects } from './projects';

/**
 * Снятый скриншот главной страницы проекта — превью для карточки «Продакшн».
 *
 * Форма намеренно повторяет `project-favicons.ts`: у обоих одна роль — ассет,
 * который панель добыла сама и отдаёт со СВОЕГО origin, — и одни и те же
 * причины держать байты в БД (каскад уносит ассет вместе с проектом, бэкап
 * снимается с БД и забирает его сам, путей нет — значит нет ни обхода путей,
 * ни заботы о `ProtectSystem=strict`).
 *
 * Разница с иконкой в цене: PNG превью — сотни килобайт против десятков.
 * Поэтому кадр ОДИН на проект, съёмка перезаписывает предыдущий.
 *
 * **Провал хранится отдельно от кадра и его не затирает.** Сайт, лежавший
 * пять минут, не должен стирать вчерашнее превью — но владелец обязан видеть,
 * что съёмка перестала получаться, и почему. Поэтому `failedAt`/`failure`
 * живут рядом с байтами, а не вместо них.
 */
export const projectScreenshots = sqliteTable('project_screenshots', {
  projectId: text('project_id')
    .primaryKey()
    .references(() => projects.id, { onDelete: 'cascade' }),
  /** PNG как его отдал браузер — мы его не пережимаем. */
  bytes: blob('bytes', { mode: 'buffer' }).notNull(),
  contentType: text('content_type').notNull(),
  /** Какой именно адрес снимали — для диагностики «почему кадр не тот». */
  sourceUrl: text('source_url').notNull(),
  /** Слабый ETag отдачи; меняется вместе с байтами. */
  etag: text('etag').notNull(),
  byteSize: integer('byte_size').notNull(),
  /** Вьюпорт съёмки: кадр другого размера панель обязана отличать, иначе
   *  растянет старый под новую рамку. */
  width: integer('width').notNull(),
  height: integer('height').notNull(),
  capturedAt: text('captured_at')
    .notNull()
    .default(sql`(datetime('now'))`),
  /** Последняя НЕУДАЧНАЯ попытка — не затирает удачный кадр выше. */
  failedAt: text('failed_at'),
  failure: text('failure'),
});
