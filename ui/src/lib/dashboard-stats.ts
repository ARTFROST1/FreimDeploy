/**
 * Обзор (dashboard.tsx) — чистые агрегаты для тайлов и спарклайна.
 * Только то, что уже приходит со страницы: список проектов (`fetchProjects`)
 * и деплои, уже загружаемые для «Последних деплоев» (до 5 на проект) —
 * никаких новых запросов (docs/superpowers/sdd/…/task-3-brief.md).
 */
import type { Deployment, DeployStatus, Project, ProjectStatus, ServerStatus } from '@fd/shared';

// §3.49: форматтер возраста лежал ЗДЕСЬ второй копией, потому что общий жил в
// `ui/src/lib/utils.ts` рядом с реэкспортом `cn` из react-пакета — импорт
// затянул бы react в тест этого модуля. Теперь у него свой дом без react.
import { coarseAgeLabel } from './format';

export interface DailyDeployCount {
  /** UTC-дата бакета, `YYYY-MM-DD`. */
  date: string;
  count: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function utcDateKey(iso: string): string {
  return iso.slice(0, 10);
}

/**
 * Деплои по дням за последние `days` (включая сегодня), от старых к новым —
 * один бакет на день, нулями для дней без деплоев. Бакет — календарный день
 * по UTC (тот же часовой пояс, что у `createdAt` с сервера), чтобы группировка
 * не зависела от таймзоны браузера. Питает спарклайн тайла «Деплои за 7 дней».
 */
export function dailyDeployCounts(
  deploys: Deployment[],
  days = 7,
  now: Date = new Date(),
): DailyDeployCount[] {
  const todayKey = utcDateKey(now.toISOString());
  const todayMidnight = Date.parse(`${todayKey}T00:00:00.000Z`);

  const buckets: DailyDeployCount[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const date = new Date(todayMidnight - i * DAY_MS).toISOString().slice(0, 10);
    buckets.push({ date, count: 0 });
  }

  const byDate = new Map(buckets.map((b) => [b.date, b]));
  for (const d of deploys) {
    const key = utcDateKey(d.createdAt);
    const bucket = byDate.get(key);
    if (bucket) bucket.count += 1;
  }

  return buckets;
}

/** Deploy statuses that represent a finished outcome, not still in flight. */
const TERMINAL_STATUSES = new Set<DeployStatus>(['success', 'failed', 'cancelled']);

/**
 * Доля успешных среди завершённых деплоев (success/failed/cancelled) за
 * последние `days` — деплои в процессе (queued/building/deploying) не
 * считаются исходом. `null`, когда завершённых деплоев в окне нет
 * (делить не на что).
 *
 * Окно ОБЯЗАТЕЛЬНО то же, что у `dailyDeployCounts`: тайл на Обзоре
 * подписан «Успешность (7 дней)» и стоит рядом со спарклайном «Деплои за
 * 7 дней». Пока окна здесь не было, доля считалась по всей истории,
 * которая пришла на страницу (до 5 деплоев на проект — это могут быть
 * месяцы), и число противоречило собственной подписи: одна давняя
 * неудача навсегда занижала «успешность за неделю».
 */
export function deploySuccessRate(
  deploys: Deployment[],
  days = 7,
  now: Date = new Date(),
): number | null {
  const todayMidnight = Date.parse(`${utcDateKey(now.toISOString())}T00:00:00.000Z`);
  const windowStart = todayMidnight - (days - 1) * DAY_MS;

  const finished = deploys.filter(
    (d) => TERMINAL_STATUSES.has(d.status) && Date.parse(d.createdAt) >= windowStart,
  );
  if (finished.length === 0) return null;
  const succeeded = finished.filter((d) => d.status === 'success').length;
  return succeeded / finished.length;
}

const PROJECT_STATUSES: ProjectStatus[] = ['created', 'active', 'deploying', 'error', 'stopped'];

/** Счётчик проектов по статусу — нулями для отсутствующих статусов. */
export function projectStatusCounts(projects: Project[]): Record<ProjectStatus, number> {
  const counts = Object.fromEntries(PROJECT_STATUSES.map((s) => [s, 0])) as Record<
    ProjectStatus,
    number
  >;
  for (const p of projects) {
    counts[p.status] += 1;
  }
  return counts;
}

/** «Сервисы онлайн»: сколько проектов сейчас `active` из общего числа. */
export function activeProjectsCount(projects: Project[]): { active: number; total: number } {
  return { active: projectStatusCounts(projects).active, total: projects.length };
}

/* ------------------------------------------------------------------ *
 * Тайл «Серверы» (ROADMAP §3.11, дизайн-спека §3.1)
 * ------------------------------------------------------------------ */

/**
 * Ровно то, что тайлу нужно от `GET /api/servers` — уже загруженного ключа
 * `['servers']`, а не нового эндпоинта.
 */
export interface ServerFleetRow {
  status: ServerStatus;
  /** Когда сервер В ПОСЛЕДНИЙ РАЗ ответил на проверку; `null` — не проверялся. */
  lastSeenAt: string | null;
}

export interface ServerFleetSummary {
  total: number;
  online: number;
  /** Значение тайла — в той же форме, что у соседнего «Проекты активны». */
  value: string;
  /**
   * Подпись под значением.
   *
   * Раньше она была ОБЯЗАНА нести возраст проверки: `servers.status` писал
   * ровно один путь — `POST /api/servers/:id/check`, то есть ручное нажатие
   * «Проверить» на странице серверов, — и «2 из 2» без возраста было бы
   * утверждением о настоящем, за которым стоит снимок неизвестной давности.
   *
   * С ROADMAP §3.49 фоновый пинг есть (`server/src/services/
   * server-health-scheduler.ts`, тик 10 минут), возраст снимка ограничен
   * сверху, и подпись стала простой: «Все на связи». Возраст остался ровно
   * для случая, когда это ограничение НЕ выполняется, — снимок старше
   * `STALE_CHECK_MS` означает, что фоновый пинг не тикает (панель
   * перезапускалась, планировщик упал), и тогда молчать о возрасте значит
   * вернуть исходное враньё. Считается по ХУДШЕМУ (самому старому) серверу —
   * то же правило, что у `worstBackupTone` в `ui/src/lib/backup-summary.ts`:
   * минимум по парку показывал бы бодрое «только что» от одного свежего.
   */
  hint: string;
  /** Есть сервер, который по последней проверке не готов принимать деплой. */
  warn: boolean;
}

/**
 * Насколько старым должен быть снимок, чтобы о нём стоило сказать вслух.
 *
 * Шесть тиков планировщика (10 минут каждый): один-два пропущенных тика —
 * это перезапуск панели, а не поломка, и подписывать ими тайл значит шуметь.
 */
export const STALE_CHECK_MS = 60 * 60_000;

/**
 * Тайл «Серверы» на Обзоре: сколько серверов на связи по ПОСЛЕДНЕЙ проверке.
 *
 * Зачем он вообще: панель — про парк чужих серверов, а Обзор до сих пор
 * говорил только про деплои, проекты и железо СВОЕГО хоста (строка CPU/RAM/
 * Disk — это `useSystemMetrics`, то есть машина, где живёт control plane).
 * Упавший клиентский сервер проявлялся только упавшими деплоями, задним
 * числом.
 */
export function summarizeServers(
  servers: ServerFleetRow[],
  now: number = Date.now(),
): ServerFleetSummary {
  const total = servers.length;
  if (total === 0) {
    return { total: 0, online: 0, value: '—', hint: 'Серверов пока нет', warn: false };
  }

  const online = servers.filter((s) => s.status === 'online').length;
  const unreachable = servers.filter((s) => s.status === 'unreachable').length;
  const provisioning = servers.filter((s) => s.status === 'provisioning').length;
  const disabled = servers.filter((s) => s.status === 'disabled').length;
  const value = `${online} из ${total}`;

  // Самая слабая улика во всём парке: сервер, который не проверялся ни разу,
  // обнуляет любую свежесть соседей.
  const never = servers.some((s) => !s.lastSeenAt);
  const oldestCheck = never
    ? null
    : servers
        .map((s) => s.lastSeenAt!)
        .reduce((oldest, iso) => (Date.parse(iso) < Date.parse(oldest) ? iso : oldest));
  // Возраст называем ТОЛЬКО когда фоновый пинг явно не тикает — см. `hint`.
  const staleAge =
    oldestCheck && now - Date.parse(oldestCheck) >= STALE_CHECK_MS
      ? coarseAgeLabel(oldestCheck, now)
      : null;

  if (unreachable > 0) {
    return {
      total,
      online,
      value,
      hint: `${unreachable} недоступен по последней проверке`,
      warn: true,
    };
  }
  if (provisioning > 0) {
    return {
      total,
      online,
      value,
      hint: `${provisioning} не готов к деплою — не хватает инструментов`,
      warn: true,
    };
  }
  if (disabled > 0) {
    return { total, online, value, hint: `${disabled} отключён`, warn: true };
  }

  return {
    total,
    online,
    value,
    hint: never
      ? 'Состояние ещё не проверялось'
      : staleAge
        ? `Все на связи · проверка устарела: ${staleAge}`
        : 'Все на связи',
    warn: false,
  };
}
