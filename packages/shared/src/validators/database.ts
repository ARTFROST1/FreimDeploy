import { z } from 'zod/v3';

/**
 * Contracts for the managed database routes (task П6).
 *
 * `PROJECT_DB_SLUG_RE` is the SAME rule `scripts/fd-db` enforces in bash and
 * the same one a project name already obeys. Duplicated here on purpose (the
 * validators package has no dependencies and cannot read a shell script): the
 * point is that the panel never sends the helper something it is going to
 * refuse, so the owner sees a clear message instead of a shell diagnostic.
 * KEEP IN SYNC with `SLUG_RE` in scripts/fd-db.
 */
export const PROJECT_DB_SLUG_RE = /^[a-z][a-z0-9-]{0,28}$/;

/**
 * Deriving the Postgres names is a pure function precisely because it happens
 * in three places (the helper, the service, the UI's explanatory text) and all
 * three must agree. '-' is legal in a project name and illegal in an unquoted
 * Postgres identifier, so it becomes '_'.
 */
export function databaseNamesFor(slug: string): { dbName: string; dbUser: string } {
  const name = `fdb_${slug.replace(/-/g, '_')}`;
  return { dbName: name, dbUser: name };
}

/**
 * ─── `listen_addresses` кластера (§3.19) ────────────────────────────────────
 *
 * Панель выдаёт проекту строку подключения на `127.0.0.1` и на свежем Debian
 * это правда: `listen_addresses = localhost` — умолчание пакета. На сервере,
 * где PostgreSQL стоял ДО Freim Deploy, настройки чужие, и управляемая база
 * вполне может слушать весь мир — а владелец увидит только loopback-строку и
 * слово «Готова». `fd-db --ensure`/`--status` спрашивают `SHOW
 * listen_addresses` и отдают значение КАК ЕСТЬ; вердикт выносится здесь, одной
 * функцией на сервер и на панель (иначе два разных ответа на один вопрос).
 *
 * Состояний ТРИ, и третье несущее: «не знаем» — это не «безопасно». Сервер,
 * который не ответил, ничего не доказал, но и пугать владельца выдумкой
 * нельзя.
 */
export type ListenAddressesVerdict = 'unknown' | 'loopback' | 'exposed';

/** Адреса, слушая которые кластер недостижим ни для кого снаружи хоста. */
const LOOPBACK_LISTEN_ADDRESSES = new Set(['localhost', '127.0.0.1', '::1']);

export function classifyListenAddresses(value: string | null | undefined): ListenAddressesVerdict {
  const parts = (value ?? '')
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0) return 'unknown';
  // ОДНОГО непетлевого адреса достаточно: `localhost,10.0.0.5` значит, что
  // кластер слушает и на 10.0.0.5 тоже.
  return parts.every((part) => LOOPBACK_LISTEN_ADDRESSES.has(part)) ? 'loopback' : 'exposed';
}

/**
 * Одна фраза на всю платформу — её показывает и тост создания базы (сервер), и
 * карточка после «Проверить на сервере» (панель). `null`, когда сказать нечего.
 *
 * Осторожно с формулировкой: `listen_addresses` — ещё не «база открыта в
 * интернет». Перед ней стоят `pg_hba.conf` и файрвол, и текст обязан
 * предлагать ПРОВЕРИТЬ, а не сообщать о взломе. И он обязан сказать, что
 * панель ничего не меняла: это чужой конфиг чужого кластера, правка которого
 * означала бы рестарт с обрывом чужих соединений.
 */
export function listenAddressesWarning(value: string | null | undefined): string | null {
  if (classifyListenAddresses(value) !== 'exposed') return null;
  return (
    `PostgreSQL на этом сервере слушает не только localhost (listen_addresses = ${value}) — ` +
    'управляемая база может быть доступна снаружи. Панель чужой конфиг кластера не меняла: ' +
    'проверьте pg_hba.conf и файрвол сервера, а при необходимости поправьте postgresql.conf вручную.'
  );
}

/**
 * `DELETE /api/projects/:id/database` — dropping a database destroys data that
 * no deploy can rebuild, so it re-authenticates with the CALLING user's
 * password even inside an authenticated session (the same rule the three
 * destructive backup routes follow — server/src/routes/backups.ts's `reauth`).
 */
export const deleteDatabaseSchema = z.object({
  password: z.string().min(1),
});

export type DeleteDatabaseInput = z.infer<typeof deleteDatabaseSchema>;

/**
 * `POST /api/projects/:id/database/password` (§3.17) — the same re-auth, and
 * deliberately its own name rather than a reuse of the schema above.
 *
 * The shape is identical today because both gates ask the same question, but
 * they guard different acts: one destroys data, the other changes a credential
 * a running site is holding. A single shared schema would make the next change
 * to either one silently apply to both.
 */
export const rotateDatabasePasswordSchema = z.object({
  password: z.string().min(1),
});

export type RotateDatabasePasswordInput = z.infer<typeof rotateDatabasePasswordSchema>;

/**
 * `POST /api/projects/:id/database/restore/dry-run` (§3.18).
 *
 * Первый символ ОБЯЗАН быть буквенно-цифровым — иначе значение вроде
 * `--target` уедет в argv restic'а как ФЛАГ, а не как позиционный id снимка
 * (то же правило, что у гранулярного восстановления в `backups.ts`). Слово
 * `latest` подходит под это же правило и разрешается внутри слоя сайтов уже на
 * сервере.
 */
export const pgRestoreDryRunSchema = z.object({
  snapshotId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/, 'Invalid snapshot id'),
});

/**
 * `POST /api/projects/:id/database/restore` — то же плюс re-auth.
 * `pg_restore --clean` уничтожает текущее содержимое базы, то есть по весу это
 * удаление, а не изменение.
 */
export const pgRestoreSchema = pgRestoreDryRunSchema.extend({
  password: z.string().min(1),
});

export type PgRestoreDryRunInput = z.infer<typeof pgRestoreDryRunSchema>;
export type PgRestoreInput = z.infer<typeof pgRestoreSchema>;
