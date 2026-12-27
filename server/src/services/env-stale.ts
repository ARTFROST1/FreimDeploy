import { and, eq, ne, or, sql } from 'drizzle-orm';
import { deployments, services } from '@fd/db';
import type { DbClient } from '@fd/db';

/**
 * Shared "are this project's env vars newer than what is live?" predicate.
 *
 * It lives in its own module because TWO callers must answer it identically:
 * the deploy pipeline (which turns a same-SHA build-skip into a rebuild) and
 * the project API (whose `envStale` flag drives the panel's "env changed since
 * the last deploy" banner). If they ever diverge, the UI tells the owner one
 * thing and the pipeline does another — the exact confusion this feature was
 * added to remove.
 */

/** Matches a trailing timezone designator: `Z`, `+03:00`, `-0500`. */
const TZ_SUFFIX = /(?:Z|[+-]\d{2}:?\d{2})$/;

/**
 * Epoch ms for a timestamp written by any of the clocks in this codebase:
 * - JS `new Date().toISOString()` — `2026-08-12T10:00:00.123Z` (the pipeline,
 *   and `projects.env_updated_at` since the strftime fix in project-service);
 * - SQLite `datetime('now')` — `2026-08-12 10:00:00`, UTC, second precision,
 *   still the default on several columns.
 *
 * Both non-`Z` forms are normalised to UTC rather than handed to `Date` as-is,
 * because `Date` guesses differently for each of them: `'2026-08-12 10:00:00'`
 * and `'2026-08-12T10:00:00'` are both read as LOCAL time (an offset of hours
 * against the UTC values they are compared with), while only the `Z`/offset
 * forms are unambiguous. Everything SQLite writes is UTC, so appending `Z` is
 * the correct reading, not a guess.
 *
 * Returns NaN on anything unparseable — callers must handle it explicitly.
 */
export function parseTimestamp(ts: string): number {
  const isoish = ts.includes('T') ? ts : ts.replace(' ', 'T');
  return Date.parse(TZ_SUFFIX.test(isoish) ? isoish : `${isoish}Z`);
}

/**
 * Did the project's env vars change after the build that is currently live?
 *
 * `projects.env_updated_at` is bumped by EVERY setProjectEnvVars call
 * (project-service.ts), including a PUT that deletes the last variable. It is
 * compared against the point in the last SUCCESSFUL deployment at which that
 * deploy READ the env — which is `started_at`, not `finished_at`:
 *
 *   started_at ── env read (buildEnvForService) ── build … activate ── finished_at
 *
 * A build takes minutes; a `setProjectEnvVars` landing anywhere inside that
 * window is NOT in the running build, but IS older than its `finished_at`. If
 * we compared against `finished_at`, the next same-SHA deploy would skip and
 * the site would keep serving values the owner already changed — precisely the
 * silent staleness this feature exists to kill. `coalesce(started_at,
 * finished_at)` keeps skip-rows (which never set `started_at`) harmless: for
 * them the finish IS the whole deployment. The cost of this direction is at
 * most one redundant rebuild for an env write made just before a deploy began.
 *
 * Three deliberate edge choices:
 * - marker NULL (env never touched) ⇒ false, i.e. skip exactly as before;
 * - marker set but NO successful deployment exists, while `currentSha` already
 *   matches (an odd state: a hand-edited row, or a project whose SHA was
 *   pre-seeded) ⇒ true. There is no build to compare against, and rebuilding is
 *   the cheap mistake here — skipping would leave the owner staring at a site
 *   that never picked up their variables;
 * - a tie (same millisecond) counts as CHANGED. The two timestamps come from
 *   two clocks (SQLite's strftime and JS's Date) whose millisecond can
 *   coincide, and the env read happens after `started_at` is stamped, so a
 *   write in that same millisecond was not in the build.
 */
export function envChangedSinceLastSuccess(
  db: DbClient,
  projectId: string,
  envUpdatedAt: string | null,
): boolean {
  if (!envUpdatedAt) return false;
  const readAt = lastSuccessfulReadPoint(db, projectId);
  if (!readAt) return true;
  const envAt = parseTimestamp(envUpdatedAt);
  const builtAt = parseTimestamp(readAt);
  // Unparseable on either side: prefer the rebuild over a silent stale skip.
  if (Number.isNaN(envAt) || Number.isNaN(builtAt)) return true;
  return envAt >= builtAt;
}

/**
 * Момент, в который последний УСПЕШНЫЙ деплой читал состояние проекта.
 *
 * `started_at`, а не `finished_at`, и почему именно так — подробно разобрано
 * над `envChangedSinceLastSuccess`.
 */
function lastSuccessfulReadPoint(db: DbClient, projectId: string): string | null {
  const last = db
    .select({
      readAt: sql<
        string | null
      >`max(coalesce(${deployments.startedAt}, ${deployments.finishedAt}))`,
    })
    .from(deployments)
    .where(and(eq(deployments.projectId, projectId), eq(deployments.status, 'success')))
    .get();
  return last?.readAt ?? null;
}

/**
 * Есть ли у проекта сервис, которого живая сборка ещё не разворачивала? (MS-F7)
 *
 * ─── Зачем ──────────────────────────────────────────────────────────────────
 *
 * Пропуск сборки по совпадению SHA спрашивал ровно две вещи: тот же ли коммит
 * и не поехали ли переменные. Состав сервисов не спрашивал никто. Живой прогон
 * MS-5 (2026-09-05): владелец добавляет сервис в интерфейсе, жмёт «Деплой» —
 * и получает зелёный `success` за 0 мс с единственной строкой «Already
 * deployed — skipping build». Юнита нет, `shared/env/<сервис>.env` нет,
 * процесса нет. Отличить это от очень быстрой сборки в панели нечем.
 *
 * Урок ровно тот же, что DEP-F16 преподал про переменные: пропуск законен
 * только тогда, когда ЖИВОЕ состояние и есть желаемое. Сервис, который ещё ни
 * разу не разворачивали, в живом состоянии не представлен ничем.
 *
 * ─── Почему по статусу, а не по времени ─────────────────────────────────────
 *
 * Первая версия сравнивала `created_at`/`updated_at` строки с временем
 * последнего успешного деплоя — и это неверно дважды. Строки сервисов пишет
 * САМ деплой по ходу дела, поэтому «новее начала деплоя» верно для каждой
 * первой сборки; а сдвиг рубежа на конец деплоя упёрся в разную точность
 * часов: `datetime('now')` в SQLite округляет до секунды, а пайплайн пишет
 * миллисекунды, и быстрый деплой то попадал в свою же секунду, то нет. Тест
 * пропуска зеленел в одиночку и краснел в наборе — то есть правило было
 * гонкой, а не правилом.
 *
 * `services.status` отвечает на нужный вопрос прямо и без часов: `'created'` —
 * значение по умолчанию для новой строки, и его снимает только успешное
 * развёртывание этого сервиса. Никакой арифметики над двумя источниками
 * времени.
 *
 * Удаление сервиса здесь НЕ ловится (строки уже нет), и это не упущение: снос
 * юнита делает сам обработчик удаления, а не следующий деплой.
 */
export function servicesChangedSinceLastSuccess(db: DbClient, projectId: string): boolean {
  const pending = db
    .select({ id: services.id })
    .from(services)
    .where(
      and(
        eq(services.projectId, projectId),
        /**
         * Два разных «ещё не на машине», и оба обязаны отменять пропуск:
         *  - `status='created'` — сервис ДОБАВИЛИ и ни разу не разворачивали
         *    (MS-F7);
         *  - `configDirty` — сервис развёрнут, но его настройки ПРАВИЛИ после
         *    этого (MS-F10). Статус при этом остаётся `active`, SHA и
         *    переменные не меняются — без флага такая правка терялась молча.
         *
         * Остановленный сервис не тянет пересборку ни по одной из причин: его
         * юнита на машине и не должно быть, разворачивать нечего.
         */
        or(
          eq(services.status, 'created'),
          and(eq(services.configDirty, true), ne(services.status, 'stopped')),
        ),
      ),
    )
    .limit(1)
    .get();
  return !!pending;
}
