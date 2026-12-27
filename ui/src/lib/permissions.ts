import { roleHasPermission, ROLE_LABELS, isRole, type Permission } from '@fd/shared';
import type { CurrentUser, PanelUser } from '@fd/shared';

/**
 * The UI half of the role model (task П4). Pure — no react — so it is testable
 * under `ui/vitest.config.ts`, which deliberately runs only `.ts` and never
 * loads jsdom (ui.md invariant 5).
 *
 * The rule these helpers exist to keep: the panel hides exactly what the server
 * refuses, never more and never less. Both sides read the same map from
 * `@fd/shared`, so there is no second table to drift — this file only decides
 * what to do when the answer is "no".
 */

/**
 * May the caller do this? `null` (not loaded yet, or an unauthenticated poll)
 * is NOT permission: an interface that renders the owner's controls for a
 * fraction of a second while `/api/auth/check` is in flight teaches people to
 * click things that then 403.
 */
export function can(user: CurrentUser | null | undefined, permission: Permission): boolean {
  if (!user) return false;
  return roleHasPermission(user.role, permission);
}

/** What to call someone: their display name, falling back to the login name. */
export function userLabel(user: Pick<PanelUser, 'username' | 'displayName'>): string {
  const name = user.displayName?.trim();
  return name && name.length > 0 ? name : user.username;
}

/** Russian label for a role, tolerant of a value this build does not know. */
export function roleLabel(role: string): string {
  return isRole(role) ? ROLE_LABELS[role] : role;
}

/**
 * «Никогда» rather than a blank cell for an account that has never logged in —
 * an empty column reads as a rendering bug, and "never logged in" is exactly
 * the row an owner is looking for when auditing who still needs access.
 */
export function lastLoginLabel(iso: string | null): string {
  if (!iso) return 'Никогда';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return 'Никогда';
  return new Date(ms).toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/**
 * Human wording for an audit event. Unknown names fall through as-is rather
 * than becoming «Неизвестное событие»: the raw dot-notation is more useful to
 * whoever is reading a trail written by a newer panel than a placeholder is.
 */
const AUDIT_EVENT_LABELS: Record<string, string> = {
  'auth.login': 'Вход',
  'auth.login_failed': 'Неудачный вход',
  'auth.logout': 'Выход',
  'auth.password_changed': 'Смена пароля',
  'auth.totp_enabled': 'Включена 2FA',
  'auth.totp_disabled': 'Отключена 2FA',
  'user.created': 'Создан аккаунт',
  'user.updated': 'Изменён аккаунт',
  'user.disabled': 'Отключён аккаунт',
  'user.deleted': 'Удалён аккаунт',
  'user.password_reset': 'Сброшен пароль',
  'env.revealed': 'Показан секрет',
  'recovery_secrets.revealed': 'Показаны секреты восстановления',
  'project.deleted': 'Удалён проект',
  'deploy.triggered': 'Запущен деплой',
  'deploy.cancelled': 'Отменён деплой',
  'settings.changed': 'Изменены настройки',
  'database.created': 'Создана база данных',
  'database.deleted': 'Удалена база данных',
  'database.dump_downloaded': 'Скачан дамп базы',
  'database.password_rotated': 'Сменён пароль базы',
  'database.restored': 'Восстановлена база из бэкапа',
  'webhook_secret.issued': 'Выдан секрет вебхука',
  'webhook_secret.revoked': 'Отозван секрет вебхука',
  'auto_deploy.enabled': 'Включён автодеплой',
  'auto_deploy.disabled': 'Выключен автодеплой',
  'github_app.created': 'Создан GitHub App',
  'github_app.installed': 'Установлен GitHub App',
  // QA F-26: событие пишет CLI-инструмент, актор в ленте — `cli@<host>`, а не
  // аккаунт панели. Без метки рисовалось бы сырым именем.
  // `user.password_reset` метку уже имеет выше — там же, где остальные
  // действия над аккаунтами; второй записи ему не нужно.
  'secrets.reencrypted': 'Секреты перешифрованы',
};

export function auditEventLabel(event: string): string {
  return AUDIT_EVENT_LABELS[event] ?? event;
}

/* ------------------------------------------------------------------ *
 * Кто в строке журнала (ROADMAP §3.41)
 * ------------------------------------------------------------------ */

/**
 * Актор строки журнала бывает трёх РАЗНЫХ природ, а колонка «Кто» печатала все
 * три одинаковым моноширинным текстом.
 *
 *  - `account` — вошедший в панель человек. Именно это читатель предполагает
 *    по умолчанию.
 *  - `shell` — `cli@<host>`: кто-то запустил инструмент из шелла НА ХОСТЕ
 *    панели (`sudo frostdeploy reset-password`, перешифровка секретов). Смысл
 *    противоположен ожидаемому: в панель никто не входил, зато у кого-то был
 *    root на машине. Формат задан `cliActorName()` в
 *    `server/src/services/audit-service.ts`; `@` в имени аккаунта невозможен
 *    (`USERNAME_RE` разрешает только `[a-z0-9_-]`), поэтому подмена исключена.
 *  - `system` — панель сама, без человека за клавиатурой: деплой по вебхуку.
 *
 * Разбор — по строке, потому что больше сервер ничего и не отдаёт: `AuditEntry`
 * несёт `username` и `userId`, а признака природы актора в контракте нет.
 * Заводить его пришлось бы серверной половиной; здесь этого достаточно,
 * поскольку оба служебных имени невозможно спутать с реальным аккаунтом.
 */
export type AuditActorKind = 'account' | 'shell' | 'system';

export interface AuditActor {
  kind: AuditActorKind;
  /** Что печатать в колонке «Кто». */
  label: string;
  /** Подпись рядом (бейдж) — `null` для обычного аккаунта. */
  badge: string | null;
  /** Расшифровка бейджа для `title`; `null` там же, где и `badge`. */
  hint: string | null;
}

const CLI_ACTOR_PREFIX = 'cli@';

export function auditActor(username: string | null | undefined): AuditActor {
  const name = (username ?? '').trim();

  if (name.startsWith(CLI_ACTOR_PREFIX)) {
    const host = name.slice(CLI_ACTOR_PREFIX.length) || 'неизвестный хост';
    return {
      kind: 'shell',
      // Хост оставляем: в парке из нескольких машин «на какой именно» — это
      // первый вопрос после «а кто вообще».
      label: name,
      badge: 'из шелла',
      hint: `Действие выполнено инструментом на хосте ${host}, а не входом в панель: в панель никто не входил, но у кого-то был доступ к серверу.`,
    };
  }

  if (name === 'system') {
    return {
      kind: 'system',
      label: 'система',
      badge: 'без человека',
      hint: 'Панель выполнила действие сама — например, деплой по вебхуку. Человека за этим нет.',
    };
  }

  return { kind: 'account', label: name || '—', badge: null, hint: null };
}

/** Events that deserve a warning colour in the trail. */
export function isAlarmingEvent(event: string): boolean {
  return (
    event === 'auth.login_failed' ||
    event === 'env.revealed' ||
    // Этими двумя значениями расшифровывается всё остальное — копия базы,
    // GitHub-токен, SSH-ключи серверов, переменные проектов.
    event === 'recovery_secrets.revealed' ||
    event === 'auth.totp_disabled' ||
    event === 'user.deleted' ||
    event === 'project.deleted' ||
    // Задача П6: удаление базы уничтожает данные, которые не пересобирает ни
    // один деплой, а дамп — это копия клиентских данных, уехавшая из парка.
    event === 'database.deleted' ||
    event === 'database.dump_downloaded' ||
    // §3.18: pg_restore --clean заменяет содержимое базы целиком.
    event === 'database.restored' ||
    // Секрет вебхука деплоит код на клиентский сервер БЕЗ сессии панели, а
    // GitHub App — то же самое сразу для всех репозиториев установки.
    event === 'webhook_secret.issued' ||
    event === 'github_app.created'
  );
}
