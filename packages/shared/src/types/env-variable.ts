/**
 * Кто записал строку окружения (§9.7).
 *
 * `platform` — значение записала САМА платформа, а не владелец: сегодня это
 * ровно `DATABASE_URL` управляемой базы (`createDatabase` в
 * `server/src/services/database-service.ts` делает upsert через
 * `upsertProjectEnvVar`). Такая строка законна, и предупреждать о ней нельзя —
 * до §9.7 отличить её от набранной руками было нечем, поэтому предупреждение
 * `platformKeysInImport` висело на импорте `.env`, то есть срабатывало и там,
 * где всё правильно.
 *
 * `owner` — всё остальное: набрано в редакторе, приехало импортом `.env` или
 * из мастера. В том числе ключ из платформенного пространства имён (`FD_*`,
 * `PORT`), набранный владельцем, — платформа такие в таблицу не пишет вовсе,
 * её собственный слой живёт только в env-файле сервиса.
 *
 * Выводится, а не хранится: колонки «кто записал» у таблицы нет. Значит,
 * происхождение известно ровно для тех ключей, у которых есть второй,
 * независимый след в БД, — сегодня это строка `databases` проекта.
 */
export type EnvVariableOrigin = 'platform' | 'owner';

export interface EnvVariable {
  id: string;
  projectId: string;
  /** Scopes the var to one service; null = shared by every service in the project. */
  serviceId: string | null;
  key: string;
  value?: string;
  isSecret: boolean;
  /**
   * Whether this value is baked into the build environment (visible to `ps`
   * on the server and to dependency scripts) rather than only injected at
   * runtime. Server always returns it (project-service.ts getProjectEnvVars);
   * typed here so the "в сборку" checkbox can read/round-trip it.
   */
  buildExposed?: boolean;
  /** Кто записал строку — см. {@link EnvVariableOrigin}. Сервер отдаёт всегда. */
  origin?: EnvVariableOrigin;
  createdAt: string;
  updatedAt: string;
}
