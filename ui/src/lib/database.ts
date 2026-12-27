import {
  listenAddressesWarning,
  type ManagedDatabase,
  type ManagedDatabaseHealth,
} from '@fd/shared';

/**
 * Presentation logic for the «База данных» card (task П6), kept out of the
 * .tsx on purpose: the panel's front-end tests must not import React (CI trap
 * — see docs/map/ui.md), so anything worth asserting lives here.
 */

export type DatabaseTone = 'ok' | 'pending' | 'error';

export interface DatabaseStatusView {
  label: string;
  tone: DatabaseTone;
  /** Longer explanation, shown under the row when there is something to explain. */
  hint: string | null;
}

/**
 * What the card says about a database, given the row AND (optionally) what the
 * host just answered.
 *
 * The interesting case is the DISAGREEMENT: the panel wrote down `ready` and
 * Postgres says the database is not there. That is the shape a restore onto a
 * fresh host has, and a card that reported the row's own optimism would hide
 * exactly the situation worth showing.
 */
export function databaseStatusView(
  database: ManagedDatabase,
  health: ManagedDatabaseHealth | null,
): DatabaseStatusView {
  if (database.status === 'creating') {
    return { label: 'Создаётся', tone: 'pending', hint: null };
  }
  if (database.status === 'dropping') {
    return {
      label: 'Удаляется',
      tone: 'pending',
      hint: 'Удаление не завершилось — попробуйте ещё раз.',
    };
  }
  if (database.status === 'error') {
    return { label: 'Ошибка', tone: 'error', hint: 'Создание не завершилось.' };
  }
  if (health && !health.ready) {
    return {
      label: 'Сервер не отвечает',
      tone: 'error',
      hint: 'PostgreSQL на сервере не запущен или недоступен.',
    };
  }
  if (health && !health.exists) {
    return {
      label: 'Базы нет на сервере',
      tone: 'error',
      hint: `Панель считает базу ${database.dbName} созданной, но на сервере её нет.`,
    };
  }
  return { label: 'Готова', tone: 'ok', hint: null };
}

/**
 * §3.19: что карточка говорит про `listen_addresses` кластера, или `null`.
 *
 * Отдельно от `databaseStatusView`, потому что это не СТАТУС базы: база может
 * быть совершенно здоровой и при этом сидеть в кластере, открытом наружу.
 * Смешать одно с другим значило бы либо покрасить рабочую базу в «Ошибка»,
 * либо спрятать предупреждение за словом «Готова».
 *
 * Текст — из `@fd/shared`: ту же фразу показывает тост создания базы на
 * сервере, и два разных ответа на один вопрос были бы хуже одного.
 */
export function databaseExposureWarning(health: ManagedDatabaseHealth | null): string | null {
  return listenAddressesWarning(health?.listenAddresses ?? null);
}

/**
 * §3.32(а): отказ, который владелец может обойти сам, и команда, которой он это
 * сделает — или `null`, если отказ обычный.
 *
 * `fd-db --ensure` умеет упереться в то, чего панель починить не может: apt не
 * пишет внутри mount-namespace её собственного юнита. Единственный выход —
 * выполнить тот же хелпер по SSH. Раньше эта команда приезжала абзацем внутри
 * тоста, то есть владелец выделял её мышью из исчезающего сообщения. Команду
 * присылает сервер (`error.details.command`), а не сочиняет панель: путь
 * хелпера знает только хост.
 */
export function manualEnsureCommand(err: unknown): string | null {
  if (typeof err !== 'object' || err === null) return null;
  const details = (err as { details?: unknown }).details;
  if (typeof details !== 'object' || details === null) return null;
  const command = (details as { command?: unknown }).command;
  return typeof command === 'string' && command.trim() !== '' ? command : null;
}

/**
 * Размер дампа человеку (§3.18). Число байт здесь не украшение: «в снимке есть
 * дамп на 12 байт» — это ровно тот случай, когда восстанавливать НЕ надо, и
 * увидеть его должно быть можно без калькулятора.
 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} Б`;
  const units = ['КБ', 'МБ', 'ГБ', 'ТБ'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

/** `postgres://user:••••••••@127.0.0.1:5432/db` — the shape, without the secret. */
export function maskedDatabaseUrl(database: ManagedDatabase): string {
  return `postgres://${database.dbUser}:••••••••@127.0.0.1:5432/${database.dbName}`;
}

/**
 * Что карточка «База данных» рисует прямо сейчас.
 *
 * Существует ради дефекта B2 (живой деплой InstaSlider, 2026-09-01): карточка
 * судила по одному лишь `data?.database ?? null` и потому НЕ отличала «сервер
 * ответил: базы нет» от «ответа нет вовсе». Любой неудавшийся (502 от хелпера,
 * обрыв связи, 429) или ещё не пришедший GET рисовался как пустая карточка с
 * кнопкой «Создать PostgreSQL» — которая на существующей базе отвечает 409
 * ALREADY_EXISTS. Второй вход в то же состояние: кнопка «Проверить на сервере»
 * меняет ключ react-query (`health` — часть ключа), и на новом ключе `data`
 * пуста, пока летит SSH-раундтрип.
 *
 * Правило приоритета: ЛЮБОЙ известный ответ сервера сильнее ошибки фонового
 * обновления. Отказ «проверить на сервере» — повод показать базу с плохим
 * статусом, а не спрятать строку, которую панель уже знает (та же логика, что
 * у `databaseStatusView` выше).
 */
export type DatabaseCardState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'empty' }
  | { kind: 'ready'; database: ManagedDatabase };

export function databaseCardState(query: {
  isPending: boolean;
  isError: boolean;
  error?: unknown;
  data?: { database: ManagedDatabase | null } | undefined;
}): DatabaseCardState {
  if (query.data) {
    return query.data.database
      ? { kind: 'ready', database: query.data.database }
      : { kind: 'empty' };
  }
  if (query.isError) {
    const message =
      query.error instanceof Error && query.error.message
        ? query.error.message
        : 'Сервер не ответил';
    return { kind: 'error', message };
  }
  return { kind: 'loading' };
}
