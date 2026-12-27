import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import type { DbClient } from '../db/client.js';
import { portalClients } from '../db/schema.js';
import { hashPassword, encrypt } from '../lib/crypto.js';
import { assertPasswordAcceptable } from '../lib/password-policy.js';
import { revokeAllForClient } from './session-service.js';
import { clearEntriesListingCache } from './entries-service.js';
import { getFileContents, GithubNotFoundError, withContentRoot } from '../lib/github-content.js';

export interface ProvisionInput {
  email: string;
  password: string;
  frostdeployBaseUrl: string;
  frostdeployProjectId: string;
  frostdeployApiKey: string;
  githubPat: string;
  repoOwner: string;
  repoName: string;
  branch: string;
  /** Подкаталог сайта в монорепе (rootDir web-сервиса из frostdeploy.json);
   *  отсутствие/пустая строка — сайт в корне репо. CMS-F1. */
  contentRoot?: string | null;
  siteUrl: string;
}

/** Thrown for a contentRoot that must never reach a GitHub path: traversal,
 *  percent-escapes, backslashes, absolute paths. RU message — it is forwarded
 *  to the panel operator as a 400. */
export class InvalidContentRootError extends Error {
  constructor(raw: string) {
    super(`Недопустимый подкаталог сайта в репозитории: «${raw}»`);
    this.name = 'InvalidContentRootError';
  }
}

/** Сегменты пути: буквы/цифры/точка/дефис/подчёркивание, без `.`/`..`. */
const CONTENT_ROOT_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const CONTENT_ROOT_MAX = 128;

/**
 * Валидация и нормализация contentRoot на провижне — единственная точка входа
 * значения в базу; `withContentRoot` (lib/github-content.ts) дальше доверяет
 * ему без повторных проверок. Тот же порядок, что в `resolveUploadTarget`
 * (content-service.ts): СНАЧАЛА декодировать percent-escapes, ПОТОМ проверять
 * — иначе `%2e%2e` складывается URL-парсером уже внутри GitHub-вызова.
 * Пустое (после обрезки слэшей/пробелов) значение — null: сайт в корне репо.
 */
export function normalizeContentRoot(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim().replace(/^\/+/, '').replace(/\/+$/, '');
  if (trimmed === '') return null;

  let decoded: string;
  try {
    decoded = decodeURIComponent(trimmed);
  } catch {
    throw new InvalidContentRootError(raw);
  }
  if (
    decoded.includes('%') ||
    decoded.length > CONTENT_ROOT_MAX ||
    !CONTENT_ROOT_RE.test(decoded) ||
    decoded.split('/').some((segment) => segment === '..' || segment === '.')
  ) {
    throw new InvalidContentRootError(raw);
  }
  return decoded;
}

/** Сайт без CMS-контракта: по `<contentRoot>/content.schema.json` в репозитории
 *  ничего нет (или PAT туда не видит). RU-текст — он доезжает до владельца
 *  панели как 400 на выдаче доступа. */
export class ContentSchemaMissingError extends Error {
  constructor(path: string) {
    super(
      `В репозитории нет файла ${path} — сайт не готов к CMS. ` +
        'Проверьте подкаталог сайта (rootDir web-сервиса) и доступ токена к репозиторию.',
    );
    this.name = 'ContentSchemaMissingError';
  }
}

/**
 * Проверяет, что у сайта вообще ЕСТЬ CMS-контракт, ДО того как клиент заведён.
 *
 * ─── Зачем ──────────────────────────────────────────────────────────────────
 *
 * Выдача доступа не проверяла ничего: клиент сайта без `content.schema.json`
 * (или с неверным `contentRoot`) провижнился «успешно», получал пароль в
 * мессенджере — и упирался в ошибку на первом же экране редактора, потому что
 * схема 404-ит. PAT в руках уже здесь, а проверка — ровно один GET; читаемая
 * 400 на выдаче честнее, чем зелёная галочка и сломанный клиент.
 *
 * ─── Почему не внутри provisionClient ───────────────────────────────────────
 *
 * `provisionClient` — операция над БАЗОЙ; сетевой пробы внутри неё не ждёт ни
 * один её вызов. Поэтому проверка стоит отдельным шагом на ОБОИХ входах
 * (`POST /admin/clients` и CLI `scripts/provision-client.ts`) — там же, где
 * решают, как об отказе рассказать: 400 в панель или строкой в stderr.
 *
 * ─── Что считается отказом ──────────────────────────────────────────────────
 *
 * ТОЛЬКО явный 404 (`GithubNotFoundError`): «файла нет» и «токен не видит
 * репозиторий» GitHub отвечает одинаково, и обе беды одинаково лишают клиента
 * редактора. Всё остальное (сеть легла, 500, rate-limit) — предупреждение в
 * лог и провижн продолжается: недоступность GitHub в эту минуту ничего не
 * говорит о готовности сайта, а блокировать из-за неё выдачу доступа значит
 * менять тихую поломку на непредсказуемую.
 */
export async function assertContentSchemaExists(input: {
  githubPat: string;
  repoOwner: string;
  repoName: string;
  branch: string;
  contentRoot?: string | null;
}): Promise<void> {
  const contentRoot = normalizeContentRoot(input.contentRoot);
  const path = withContentRoot(contentRoot, 'content.schema.json');
  try {
    await getFileContents(input.repoOwner, input.repoName, path, input.branch, input.githubPat);
  } catch (err) {
    if (err instanceof GithubNotFoundError) throw new ContentSchemaMissingError(path);
    console.warn(
      `Не удалось проверить ${path} перед выдачей доступа (провижн продолжен):`,
      err instanceof Error ? err.message : err,
    );
  }
}

/** Thrown when a portal client row already exists for the given email (unique constraint on `portal_clients.email`). */
export class DuplicateEmailError extends Error {
  constructor(email: string) {
    super(`A client with email ${email} already exists`);
    this.name = 'DuplicateEmailError';
  }
}

/**
 * Provisions one portal client row: hashes the password, encrypts the
 * FrostDeploy portal key and GitHub PAT, and normalizes siteUrl down to its
 * origin. Shared by the loopback admin API (src/routes/admin.ts) and the CLI
 * script (scripts/provision-client.ts) so both entry points insert
 * identically. Throws DuplicateEmailError on a repeated email instead of the
 * raw SqliteError so callers don't need to know the storage engine.
 *
 * ASYNC because `hashPassword` is (async scrypt — see lib/crypto.ts).
 *
 * `assertPasswordAcceptable` is called HERE rather than only in the route
 * schema: the CLI path never goes through zod, and the audit finding was that
 * BOTH provisioning entry points accepted `z.string().min(1)`. Throws
 * `WeakPasswordError` (lib/password-policy.ts) with a client-facing RU reason.
 *
 * `mustChangePassword` is set on every provision: the password is chosen by
 * the owner and delivered over WhatsApp/Telegram, so it must be a one-shot
 * credential the client is forced to replace before they can edit anything
 * (middleware/password-gate.ts).
 */
export async function provisionClient(
  db: DbClient,
  encryptionKey: string,
  input: ProvisionInput,
): Promise<{ id: string; email: string }> {
  assertPasswordAcceptable(input.password);
  // Как и пароль — проверяется В СЕРВИСЕ, не только в zod-схеме роута: CLI
  // (scripts/provision-client.ts) приходит сюда напрямую.
  const contentRoot = normalizeContentRoot(input.contentRoot);
  const passwordHash = await hashPassword(input.password);
  try {
    return db
      .insert(portalClients)
      .values({
        email: input.email,
        passwordHash,
        mustChangePassword: true,
        frostdeployBaseUrl: input.frostdeployBaseUrl,
        frostdeployProjectId: input.frostdeployProjectId,
        frostdeployApiKeyEncrypted: encrypt(input.frostdeployApiKey, encryptionKey),
        githubPatEncrypted: encrypt(input.githubPat, encryptionKey),
        repoOwner: input.repoOwner,
        repoName: input.repoName,
        branch: input.branch,
        contentRoot,
        siteUrl: new URL(input.siteUrl).origin,
      })
      .returning({ id: portalClients.id, email: portalClients.email })
      .get();
  } catch (err) {
    if (err instanceof Database.SqliteError && err.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      throw new DuplicateEmailError(input.email);
    }
    throw err;
  }
}

/** The subset of a portal_clients row safe to expose over the admin API — no hash, no ciphertexts. */
export interface ClientListItem {
  id: string;
  email: string;
  frostdeployProjectId: string;
  siteUrl: string;
  /** Подкаталог сайта в монорепе (CMS-F1) — не секрет, а путь; панель
   *  сравнивает его с rootDir web-сервиса проекта и видит расхождение
   *  (`GET /api/cms/clients`, server/src/routes/cms.ts). Без него панель не
   *  могла даже УЗНАТЬ, что копия протухла. */
  contentRoot: string | null;
  createdAt: string;
}

/** Lists all portal clients, projecting only fields safe to show the panel operator. */
export function listClients(db: DbClient): ClientListItem[] {
  return db
    .select({
      id: portalClients.id,
      email: portalClients.email,
      frostdeployProjectId: portalClients.frostdeployProjectId,
      siteUrl: portalClients.siteUrl,
      contentRoot: portalClients.contentRoot,
      createdAt: portalClients.createdAt,
    })
    .from(portalClients)
    .all();
}

/**
 * Owner-initiated password reset. Returns null if no client has that id.
 *
 * Three things happen together, and the atomicity matters: the hash is
 * replaced, `mustChangePassword` is raised (the new password was again chosen
 * and transmitted by someone other than the client), and EVERY live session of
 * that client is revoked. The last one was audit finding H-9 — a reset used to
 * leave stolen cookies working for the remainder of their 24h, which made
 * "reset the password" useless as an incident response. Both writes run inside
 * one `db.transaction`, so there is no window in which the new password is
 * live while old sessions still are (or vice versa).
 *
 * `revokedSessions` is returned so the admin API can tell the operator how
 * many devices were kicked.
 */
export async function resetClientPassword(
  db: DbClient,
  id: string,
  password: string,
): Promise<{ id: string; revokedSessions: number } | null> {
  assertPasswordAcceptable(password);
  // Hashed BEFORE opening the transaction: scrypt is async and takes tens of
  // milliseconds, and better-sqlite3 transactions are synchronous — awaiting
  // inside one is not possible (and holding a write lock that long would be
  // wrong even if it were).
  const passwordHash = await hashPassword(password);

  return db.transaction((tx) => {
    const updated = tx
      .update(portalClients)
      .set({ passwordHash, mustChangePassword: true })
      .where(eq(portalClients.id, id))
      .returning({ id: portalClients.id })
      .get();
    if (!updated) return null;
    const revokedSessions = revokeAllForClient(tx as unknown as DbClient, id);
    return { id: updated.id, revokedSessions };
  });
}

/**
 * Переселяет сайт клиента на новый адрес. Единственная запись, которая трогает
 * `siteUrl` после провижна.
 *
 * ─── Зачем ──────────────────────────────────────────────────────────────────
 *
 * `siteUrl` — единственное место во всей платформе, где платформенный адрес
 * проекта (`<имя>.<домен платформы>`) ХРАНИТСЯ копией, а не выводится: портал —
 * отдельный сервис со своей базой и вычислить его сам не может. Пока этого
 * роута не было, смена домена платформы делала копию протухшей, и починить её
 * можно было только отзывом и повторной выдачей доступа — то есть клиент
 * получал новый пароль и новый API-ключ из-за переезда, к которому не имел
 * никакого отношения.
 *
 * Поэтому здесь НЕТ ничего из `resetClientPassword`: ни ротации ключей, ни
 * `mustChangePassword`, ни отзыва сессий. Переезд адреса — не инцидент
 * безопасности, и выкидывать клиента из редактора посреди работы он не должен.
 *
 * `siteUrl` нормализуется до origin ровно так же, как в `provisionClient`:
 * значение уходит в `frame-ancestors` и в src iframe'а, где путь и query не
 * значат ничего, а расхождение двух путей записи значило бы, что один и тот же
 * адрес хранится в двух формах.
 *
 * Возвращает null, если клиента с таким id нет.
 */
export function updateClientSiteUrl(
  db: DbClient,
  id: string,
  siteUrl: string,
): { id: string; siteUrl: string } | null {
  const origin = new URL(siteUrl).origin;
  const updated = db
    .update(portalClients)
    .set({ siteUrl: origin })
    .where(eq(portalClients.id, id))
    .returning({ id: portalClients.id, siteUrl: portalClients.siteUrl })
    .get();
  return updated ?? null;
}

/**
 * Переселяет клиента в другой подкаталог сайта внутри репозитория.
 * Единственная запись, которая трогает `content_root` после провижна.
 *
 * ─── Зачем ──────────────────────────────────────────────────────────────────
 *
 * `content_root` фиксировался на провижне (rootDir web-сервиса, панель отдаёт
 * его один раз при выдаче доступа) и не менялся больше НИКОГДА. Смена rootDir
 * проекта в панели после выдачи доступа ломала клиента молча: каждый вызов
 * GitHub уходит через `withContentRoot` (lib/github-content.ts), а значит все
 * пути мимо — 404 на схеме первым же экраном, и никакого объяснения. Лечилось
 * это только отзывом и повторной выдачей доступа, то есть клиент получал новый
 * пароль и новый API-ключ из-за переезда каталога, к которому не имел
 * отношения. Ровно та же болезнь, что была у `siteUrl`, и ровно то же лекарство
 * — см. `updateClientSiteUrl` выше.
 *
 * Роут так же намеренно узкий: ни ротации ключей, ни `mustChangePassword`, ни
 * отзыва сессий — переезд каталога не инцидент безопасности.
 *
 * ─── Кэши ───────────────────────────────────────────────────────────────────
 *
 * Ключи кэшей схемы и значений коллекций включают `contentRoot`
 * (content-service.ts), поэтому промахиваются сами. А вот листинг entries
 * ключуется парой `clientId:collection` — после переезда он бы ещё 30 секунд
 * отдавал файлы ИЗ СТАРОГО каталога вместе с их sha, то есть первое же
 * удаление или сохранение целилось бы в чужой путь. Поэтому здесь он
 * сбрасывается явно. ETag-память ассетов (routes/content.ts, 5 мин) НЕ
 * сбрасывается: она живёт в модуле роута, а сервис в роуты не ходит; худшее,
 * что она даёт, — до пяти минут старой миниатюры в форме.
 *
 * Бросает `InvalidContentRootError` на traversal/percent-escape — та же
 * `normalizeContentRoot`, что и на провижне. Возвращает null, если клиента с
 * таким id нет.
 */
export function updateClientContentRoot(
  db: DbClient,
  id: string,
  rawContentRoot: string | null | undefined,
): { id: string; contentRoot: string | null } | null {
  const contentRoot = normalizeContentRoot(rawContentRoot);
  const updated = db
    .update(portalClients)
    .set({ contentRoot })
    .where(eq(portalClients.id, id))
    .returning({ id: portalClients.id, contentRoot: portalClients.contentRoot })
    .get();
  if (!updated) return null;
  clearEntriesListingCache();
  return updated;
}

/**
 * Deletes a portal client. `portal_drafts` rows cascade via the FK
 * (`onDelete: 'cascade'` in schema.ts), which requires `PRAGMA foreign_keys =
 * ON` — set by createDb (src/db/client.ts) in production and by the test's
 * makeDb helper. Returns false if no client has that id.
 */
export function deleteClient(db: DbClient, id: string): boolean {
  const result = db
    .delete(portalClients)
    .where(eq(portalClients.id, id))
    .returning({ id: portalClients.id })
    .get();
  return result !== undefined;
}
