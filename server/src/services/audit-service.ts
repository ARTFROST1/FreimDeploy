import { hostname, userInfo } from 'node:os';
import { and, desc, eq, lt } from 'drizzle-orm';
import { auditLog, type DbClient } from '@fd/db';
import type { AuditEntry } from '@fd/shared';

/**
 * The audit trail (task П4).
 *
 * Donor principle — coolify (Apache-2.0): bootstrap/helpers/audit.php's
 * `auditLog`. Two rules carried over verbatim because both are load-bearing:
 *
 *  1. **It never throws.** An audit write that can fail the request it describes
 *     is a denial-of-service on the panel with extra steps: a full disk, a
 *     locked table or a schema not yet migrated would start refusing logins.
 *     Every write is wrapped; a failure goes to the process log and nothing else.
 *  2. **It never carries secrets.** The contract is on the caller — `details`
 *     gets identifiers and outcomes, not values. `redactDetails` below is a
 *     backstop for the day someone forgets, not permission to be careless: it
 *     drops any key whose NAME looks like a credential, because the one thing
 *     worse than no audit trail is an audit trail that is itself a secret store
 *     (readable by every owner, kept for 90 days, and copied into every backup).
 */

/** Retention, swept by the existing daily cleanup job. */
export const AUDIT_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * Known events, dot-namespaced. Not an enum on the column — an unknown event
 * name must still be recordable — but a named list keeps the vocabulary from
 * sprawling into `user.disabled` / `users.disable` / `user_disabled`.
 */
export const AUDIT_EVENTS = {
  loginOk: 'auth.login',
  loginFailed: 'auth.login_failed',
  logout: 'auth.logout',
  passwordChanged: 'auth.password_changed',
  totpEnabled: 'auth.totp_enabled',
  totpDisabled: 'auth.totp_disabled',
  userCreated: 'user.created',
  userUpdated: 'user.updated',
  userDisabled: 'user.disabled',
  userDeleted: 'user.deleted',
  userPasswordReset: 'user.password_reset',
  envRevealed: 'env.revealed',
  // QA F-8: the platform-wide GitHub PAT gets the same treatment as a project
  // env secret — showing it is a deliberate act by a named account, and with
  // several accounts on the panel it has to leave a trace. `details` is empty
  // on purpose: there is exactly one PAT, so there is no key to name, and the
  // value must never be recorded.
  githubPatRevealed: 'github_pat.revealed',
  /**
   * PLT-F16: пароль-фраза бэкапа и `ENCRYPTION_KEY`, показанные владельцу.
   * Третье и последнее осознанное раскрытие в продукте (инвариант в
   * `docs/map/security.md`), и самое тяжёлое: этими двумя значениями
   * расшифровывается ВСЁ — офлайн-копия базы, GitHub-токен, SSH-ключи
   * серверов, переменные проектов. Поэтому след обязателен.
   * `details` пуст намеренно: называть нечего (секрета ровно два, оба
   * известны по имени события), а значения писать нельзя.
   */
  recoverySecretsRevealed: 'recovery_secrets.revealed',
  projectDeleted: 'project.deleted',
  /**
   * §4.3: панель САМА переписала `repo_url` проекта, узнав репозиторий по
   * числовому id под новым именем (перенос на другой аккаунт или
   * переименование).
   *
   * Событие обязательно, хотя действие и автоматическое: панель без спроса
   * меняет то, что владелец задавал руками и что определяет, ЧЕЙ код поедет
   * на его сервер. Молчаливая правка такого поля — ровно тот случай, когда
   * «оно само» неотличимо от «кто-то подменил»: след нужен, чтобы отличить.
   * Пишутся оба имени, старое и новое, — иначе по ленте не восстановить, что
   * именно произошло.
   */
  projectRepoRenamed: 'project.repo_renamed',
  /**
   * §8.0: панель САМА перевела вебхук GitHub App на свой текущий домен.
   *
   * Правка живёт не в базе панели, а на GitHub, в приложении владельца, — и
   * решает, КУДА GitHub шлёт пуши всех его репозиториев. Такое действие
   * обязано оставлять след, даже автоматическое: иначе «вебхук ушёл на другой
   * адрес» по ленте не отличить от подмены. Пишутся оба адреса.
   */
  githubAppWebhookUpdated: 'github_app.webhook_updated',
  deployTriggered: 'deploy.triggered',
  deployCancelled: 'deploy.cancelled',
  settingsChanged: 'settings.changed',
  serverSshHostKeyPinned: 'server.ssh_host_key_pinned',
  serverSshHostKeyRotated: 'server.ssh_host_key_rotated',
  serverSshHostKeyInvalidated: 'server.ssh_host_key_invalidated',
  // Спека 2026-09-07: запуск обновления панели из интерфейса. Событие
  // ОБЯЗАТЕЛЬНО, потому что действие переживает сессию: панель и портал
  // перезапустятся через минуту-две, и «кто нажал» иначе не восстановить.
  // Автоматический старт в аудит не пишет — у него нет актора, его след —
  // журнал юнита и self_update_last_run.
  panelUpdateStarted: 'panel.update_started',
  // Task П6 («БД как сервис»): creating a database provisions a role on a
  // client host, deleting one destroys data no deploy can rebuild, and the
  // dump leaves the fleet entirely. All three are worth a line; none of them
  // carries the credential.
  databaseCreated: 'database.created',
  databaseDeleted: 'database.deleted',
  databaseDumpDownloaded: 'database.dump_downloaded',
  // §3.17: ротация пароля управляемой базы. Событие обязательно ровно потому,
  // что действие ТИХОЕ: строка подключения меняется под работающим сайтом, и
  // «почему проект вдруг не может подключиться к базе» — это вопрос, на
  // который отвечает только журнал. Пароля в `details` нет ни старого, ни
  // нового: там имя базы и что стало с `DATABASE_URL`.
  databasePasswordRotated: 'database.password_rotated',
  // §3.18: восстановление управляемой базы из ночного снимка. `pg_restore
  // --clean` заменяет содержимое целиком — по весу это удаление, и через месяц
  // на вопрос «откуда в базе данные позавчерашнего дня» отвечает только
  // журнал. В `details` — id снимка и число проигнорированных операторов:
  // «восстановлено с семью пропусками» это отдельное состояние базы.
  databaseRestored: 'database.restored',
  // Финальное ревью волны, F3 — асимметрия журнала. Оба секрета ниже дают
  // право ЗАПУСТИТЬ ДЕПЛОЙ без сессии панели, то есть провести код на чужой
  // сервер: выдача одного из них — событие того же веса, что «показан
  // секрет», и без него в ленте виден только результат (`deploy.triggered`
  // от `system`), но не то, кто открыл эту дверь.
  webhookSecretIssued: 'webhook_secret.issued',
  webhookSecretRevoked: 'webhook_secret.revoked',
  // Та же дверь, третьим ключом. Секрет вебхука и GitHub App дают возможность
  // ПОЗВАТЬ панель без сессии; `auto_deploy` решает, послушает ли она этот
  // зов. Включённый автодеплой — это разрешение любому пушу в отслеживаемую
  // ветку провести код на клиентский сервер, и до сих пор оно ставилось и
  // снималось бесследно. Живой инцидент 03.09.2026 (les-mubles): пуши
  // доходили, деплоя не было, и вопрос «а тумблер вчера вообще был включён?»
  // упирался в пустоту — колонка `projects.auto_deploy` хранит только «сейчас»,
  // а `updated_at` затирается любым деплоем.
  autoDeployEnabled: 'auto_deploy.enabled',
  autoDeployDisabled: 'auto_deploy.disabled',
  // GitHub App — та же дверь, но на весь парк сразу: App'ом подписаны вебхуки
  // ВСЕХ репозиториев установки, а его приватный ключ лежит в панели.
  githubAppCreated: 'github_app.created',
  githubAppInstalled: 'github_app.installed',
  // QA F-26: `server/scripts/reencrypt.ts` rewrites EVERY stored secret in the
  // panel — ssh keys, env values, the GitHub App's private key, TOTP secrets,
  // managed-database passwords. Nothing else in the system touches that much
  // at once, and until now it left no trace at all: someone investigating
  // «почему после этой ночи ничего не расшифровывается» had only the process
  // log of a run that may not have been kept. Named for what actually happened
  // (secrets were re-sealed) rather than «key rotated», because the same tool
  // also just upgrades legacy envelopes under an UNCHANGED key — the `keyId`
  // in `details` is what tells the two apart.
  secretsReencrypted: 'secrets.reencrypted',
} as const;

export type AuditEvent = (typeof AUDIT_EVENTS)[keyof typeof AUDIT_EVENTS];

/**
 * Key names that must never appear in `details`, matched case-insensitively on
 * the key rather than the value: a secret's VALUE is unrecognisable by
 * construction, its name almost never is.
 */
const SECRET_KEY_RE =
  /(password|passwd|secret|token|apikey|api_key|private|credential|totp|recovery|pem|cookie|session|hash|signature|authorization|(?:^|[^a-z])pat(?:[^a-z]|$))/i;

/** Value cap: an audit row is a fact, not a log line. */
const MAX_VALUE_LEN = 200;

/**
 * How deep the walk goes before it stops describing and starts summarising.
 *
 * Bounded for real (review M5: the comment used to promise "one level" while
 * the code recursed without limit). A cycle would already be caught by
 * `recordAudit`'s try/catch — `JSON.stringify` throws on one — but "caught by
 * the outer handler" means the entry is LOST, and an audit trail that silently
 * drops the interesting rows is worse than one that truncates them. Three
 * levels covers every `details` shape this codebase builds.
 */
const MAX_DEPTH = 3;

export function redactDetails(
  details: Record<string, unknown>,
  depth = 0,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(details)) {
    if (value === undefined) continue;
    if (SECRET_KEY_RE.test(key)) {
      out[key] = '[redacted]';
      continue;
    }
    if (typeof value === 'string') {
      out[key] = value.length > MAX_VALUE_LEN ? `${value.slice(0, MAX_VALUE_LEN)}…` : value;
    } else if (value === null || typeof value === 'number' || typeof value === 'boolean') {
      out[key] = value;
    } else if (Array.isArray(value)) {
      out[key] = value.slice(0, 20).map((v) => (typeof v === 'object' ? '[object]' : v));
    } else if (depth >= MAX_DEPTH) {
      // Nested objects are where secrets hide from a key-name check, so past the
      // limit the value is dropped entirely rather than copied unexamined.
      out[key] = '[nested]';
    } else {
      out[key] = redactDetails(value as Record<string, unknown>, depth + 1);
    }
  }
  return out;
}

export interface AuditContext {
  event: string;
  userId?: string | null;
  username?: string | null;
  ip?: string | null;
  details?: Record<string, unknown>;
}

/**
 * Record one entry. Best-effort by contract: callers on the REQUEST path must
 * not `await` a result, must not branch on success, and must not wrap this in
 * their own try/catch.
 *
 * The boolean says whether the row landed. It exists for the CLI tools in
 * `server/scripts/`, which have a human staring at their output and nothing
 * else: when the trail cannot be written, `frostdeploy reset-password` still
 * resets the password and says so out loud, which is strictly better than
 * either failing or lying. A request handler has no such use for it — its
 * caller is a browser, and «журнал не записался» is not an HTTP outcome — so
 * ignoring the return value stays the norm.
 */
export function recordAudit(db: DbClient, ctx: AuditContext): boolean {
  try {
    const details = ctx.details ? redactDetails(ctx.details) : null;
    db.insert(auditLog)
      .values({
        userId: ctx.userId ?? null,
        username: ctx.username ?? 'system',
        event: ctx.event,
        ip: ctx.ip ?? null,
        details: details && Object.keys(details).length > 0 ? JSON.stringify(details) : null,
      })
      .run();
    return true;
  } catch (err) {
    // Deliberately swallowed. Losing an audit row is bad; failing the action it
    // was describing is worse.
    console.warn(`[audit] failed to record ${ctx.event}: ${(err as Error).message}`);
    return false;
  }
}

/**
 * How the trail names an action run from the server shell (QA F-26).
 *
 * A CLI tool has no session and no logged-in account, so there is no honest
 * panel user to put in `username`. Writing `owner` would be a forgery in the
 * one column the trail exists to answer — «кто» — and the person reading it
 * during an incident would conclude that someone logged in, which is exactly
 * what did NOT happen. `system` is taken and already means something else: an
 * action the panel itself performed with nobody at the keyboard (a webhook
 * deploy). A human with a shell on the panel host is a third thing.
 *
 * So the actor is `cli@<host>`, and it cannot be confused with a panel account
 * even by accident: `@` is not a legal character in a username (`USERNAME_RE`
 * in `packages/shared/src/validators/user.ts` allows `[a-z0-9_-]` only), so no
 * account can ever be created that would collide with it. A bare `cli` would
 * have collided — three characters, all legal.
 *
 * `os.hostname()` is not supposed to throw, but this runs on the recovery path
 * of a panel nobody can log into, so it is wrapped like everything else here.
 */
export function cliActorName(): string {
  let host = '';
  try {
    host = hostname();
  } catch {
    host = '';
  }
  return `cli@${host || 'unknown-host'}`;
}

/** The unix account that ran the tool — `root` and `frostdeploy` are not the
 * same finding in an incident. `undefined` (dropped by `redactDetails`) when
 * the process has no passwd entry, which happens in minimal containers. */
function osUserName(): string | undefined {
  try {
    return userInfo().username;
  } catch {
    return undefined;
  }
}

/**
 * Record an entry for a tool run from the server shell: `cli@<host>` as the
 * actor, no `user_id` (there is no account behind it), no IP (there is no
 * connection), and the unix user in `details`.
 *
 * Same never-throws contract as `recordAudit`, and doubly so: the tools that
 * call this are the way back into a panel that is already broken, so a journal
 * that cannot be written must cost them nothing. The returned boolean lets the
 * tool say «пароль сброшен, но записать это в журнал не удалось» instead of
 * silently doing half the job.
 */
export function recordCliAudit(
  db: DbClient,
  event: string,
  details: Record<string, unknown> = {},
): boolean {
  try {
    return recordAudit(db, {
      event,
      userId: null,
      username: cliActorName(),
      ip: null,
      details: { ...details, osUser: osUserName() },
    });
  } catch (err) {
    // Unreachable through `recordAudit` (it swallows everything itself), kept
    // because the callers of this function are recovery tools: no line of code
    // between «пароль сброшен» and the operator's screen is allowed to throw.
    console.warn(`[audit] failed to record ${event}: ${(err as Error).message}`);
    return false;
  }
}

export interface ListAuditOptions {
  limit?: number;
  /** Exact event name, or a `prefix.` filter such as `auth.`. */
  event?: string;
}

export function listAudit(db: DbClient, opts: ListAuditOptions = {}): AuditEntry[] {
  const limit = Math.min(Math.max(opts.limit ?? 200, 1), 1000);
  const rows = opts.event
    ? db
        .select()
        .from(auditLog)
        .where(eq(auditLog.event, opts.event))
        .orderBy(desc(auditLog.ts), desc(auditLog.id))
        .limit(limit)
        .all()
    : db.select().from(auditLog).orderBy(desc(auditLog.ts), desc(auditLog.id)).limit(limit).all();

  return rows.map((row) => ({
    id: row.id,
    ts: row.ts,
    userId: row.userId,
    username: row.username,
    event: row.event,
    ip: row.ip,
    details: parseDetails(row.details),
  }));
}

/** Distinct event names present in the trail — populates the UI's filter. */
export function listAuditEvents(db: DbClient): string[] {
  const seen = new Set(
    db
      .select({ event: auditLog.event })
      .from(auditLog)
      .orderBy(desc(auditLog.ts))
      .limit(2000)
      .all()
      .map((r) => r.event),
  );
  return [...seen].sort();
}

function parseDetails(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * 90-day retention, called from the existing daily cleanup job
 * (`backup-scheduler.ts`'s `runCleanupJob`, which already prunes
 * `deployment_logs`) rather than a timer of its own.
 */
export function pruneAuditLog(db: DbClient, now: number = Date.now()): number {
  const cutoff = new Date(now - AUDIT_RETENTION_MS).toISOString().replace('T', ' ').slice(0, 19);
  return db.delete(auditLog).where(lt(auditLog.ts, cutoff)).run().changes;
}

/** Entries for one account — used by the account detail view. */
export function listAuditForUser(db: DbClient, userId: string, limit = 50): AuditEntry[] {
  return db
    .select()
    .from(auditLog)
    .where(and(eq(auditLog.userId, userId)))
    .orderBy(desc(auditLog.ts))
    .limit(Math.min(Math.max(limit, 1), 500))
    .all()
    .map((row) => ({
      id: row.id,
      ts: row.ts,
      userId: row.userId,
      username: row.username,
      event: row.event,
      ip: row.ip,
      details: parseDetails(row.details),
    }));
}
