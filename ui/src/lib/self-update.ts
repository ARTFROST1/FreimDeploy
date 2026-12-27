/**
 * Чистая половина карточки «Обновления» (спека 2026-09-07-self-update, §5.1).
 *
 * Здесь живёт всё, что превращает `SelfUpdateStatus` в слова и в состояние
 * экрана; в `components/settings-update-section.tsx` остаётся разметка и
 * запросы. Раздел труда тот же, что у `notify-settings.ts` и `confirm-store.ts`,
 * и по той же причине: `ui/vitest.config.ts` не поднимает jsdom и берёт только
 * `*.test.ts` (инвариант 5 карты docs/map/ui.md) — логику, спрятанную в `.tsx`,
 * тестировать было бы нечем.
 */
import type { SelfUpdateBlockedReason, SelfUpdateRun, SelfUpdateStatus } from '@fd/shared';

import { coarseAgeLabel } from '@/lib/format';
import { ru } from '@/i18n';

/**
 * Ручное обновление — единственный путь, когда юнита `fd-selfupdate.service`
 * на хосте ещё нет (установка старше этой волны).
 *
 * Команда — ЛИТЕРАЛ здесь и аргумент словарной функции, а не часть строки
 * словаря: `frostdeploy` — имя на диске чужого сервера, и перевод его вместе
 * с фразой выдал бы владельцу нерабочую инструкцию (рамка `AGENTS.md`,
 * замок `platform-i18n-extraction.test.ts`).
 */
const MANUAL_UPDATE_COMMAND = 'sudo frostdeploy update';

/**
 * Куда идти, если панель не вернулась. Тот же приём, что и выше: команда —
 * литерал здесь, а фраза вокруг — функция словаря.
 */
const STATUS_COMMAND = 'sudo frostdeploy status';

/**
 * Сколько ждём возвращения панели, прежде чем признать прогон потерянным.
 *
 * Три минуты — из спеки (§5.1): столько занимает худший честный рестарт
 * (миграции + healthcheck). Дальше молчать нельзя: без потолка карточка
 * крутила бы «Панель перезапускается…» до конца сессии и на сервере, который
 * не поднялся вовсе, — то есть ровно тогда, когда человеку НУЖНО идти на
 * сервер, экран бы его успокаивал.
 */
export const RESTART_CEILING_MS = 3 * 60_000;

/**
 * Что показывать вместо кнопки, пока идёт прогон.
 *
 * `restarting` отдельно от `running` не ради красоты: пока systemd поднимает
 * новый релиз, панели по адресу НЕТ — запросы падают. Без этого состояния
 * карточка объявляла бы штатный рестарт ошибкой ровно в тот момент, когда всё
 * идёт по плану.
 *
 * `noop` — прогон закончился ничем: CLI ответил «Already on X» (exit 0), и
 * версия осталась прежней. Это НЕ провал и не «идёт»: без своего состояния
 * такой прогон навсегда застревал бы в «Обновляется…».
 *
 * `lost` — панель не вернулась за `RESTART_CEILING_MS`.
 *
 * Терминальные состояния (`done`, `failed`, `noop`, `lost`) возвращают кнопку
 * и успокаивают опрос; `running`/`restarting` — нет.
 */
export type UpdateProgress =
  | 'idle'
  | 'running'
  | 'restarting'
  | 'done'
  | 'failed'
  | 'noop'
  | 'lost';

/** Почему кнопка «Обновить» недоступна — словами. `null` = препятствий нет. */
export function blockedReasonText(reason: SelfUpdateBlockedReason | null): string | null {
  switch (reason) {
    case 'dev':
      return ru.platformSettingsUpdateReasonDev;
    case 'no_update':
      return ru.platformSettingsUpdateReasonNoUpdate;
    case 'unit_missing':
      return ru.platformSettingsUpdateReasonUnitMissing(MANUAL_UPDATE_COMMAND);
    case 'running':
      return ru.platformSettingsUpdateReasonRunning;
    case 'queue_busy':
      return ru.platformSettingsUpdateReasonQueueBusy;
    default:
      return null;
  }
}

/**
 * Состояние прогона по тому, что видно снаружи: что ответил сервер, с какой
 * версии стартовали, падают ли сейчас запросы и как давно.
 *
 * Порядок веток — это и есть содержание функции:
 *   1. не стартовали (`startedFrom === null`) — карточка в покое, что бы ни
 *      лежало в статусе;
 *   2. версия сменилась — готово, и это СИЛЬНЕЕ падающих запросов: панель уже
 *      ответила, просто новым релизом;
 *   3. запись о прогоне ИМЕННО ЭТОГО запуска (`fromVersion === startedFrom`)
 *      перестала быть `pending` — прогон КОНЧИЛСЯ, каким бы ни был исход;
 *      чужая старая запись текущий прогон не гасит;
 *   4. запросы падают — рестарт; дольше `RESTART_CEILING_MS` — потеря;
 *   5. иначе — идёт.
 *
 * Ветка 3 разбирает исход целиком, а не один только `failed`. Это ловушка,
 * из-за которой карточка зависала: CLI отвечает «Already on X» и exit 0, а
 * сервер пишет `result: 'noop'` — версия при этом не меняется, провала нет, и
 * без разбора этого случая экран крутил бы «Обновляется…» вечно. `success`
 * при неизменной версии случиться не должен вовсе, но и молчать о нём нельзя:
 * читаем как «готово», потому что сервер объявил прогон удачным.
 */
export function updateProgress(args: {
  status: SelfUpdateStatus | undefined;
  startedFrom: string | null;
  fetchFailing: boolean;
  /** Момент, с которого опросы падают подряд; `null` — не падают. */
  restartingSince: number | null;
  nowMs: number;
}): UpdateProgress {
  const { status, startedFrom, fetchFailing, restartingSince, nowMs } = args;
  if (startedFrom === null) return 'idle';
  if (status?.currentVersion && status.currentVersion !== startedFrom) return 'done';

  const run = status?.lastRun;
  if (run && run.fromVersion === startedFrom && run.result !== 'pending') {
    if (run.result === 'failed') return 'failed';
    if (run.result === 'noop') return 'noop';
    return 'done';
  }

  if (fetchFailing) {
    const failingFor = restartingSince === null ? 0 : nowMs - restartingSince;
    return failingFor > RESTART_CEILING_MS ? 'lost' : 'restarting';
  }
  return 'running';
}

/**
 * Как часто спрашивать сервер о статусе.
 *
 * Три секунды — только пока прогон ИДЁТ: владелец смотрит на индикатор и ждёт
 * смены номера. Все терминальные состояния (в том числе провал и `noop`,
 * которые сами по себе уже не изменятся) — раз в минуту: карточка настроек не
 * повод долбить сервер до конца сессии.
 */
export function pollIntervalMs(progress: UpdateProgress): number {
  return progress === 'running' || progress === 'restarting' ? 3_000 : 60_000;
}

/** Прогон ещё в полёте — второй запускать нечего, кнопка ждёт. */
export function isProgressBusy(progress: UpdateProgress): boolean {
  return progress === 'running' || progress === 'restarting' || progress === 'done';
}

/**
 * Подпись рядом с кнопкой для состояний прогона. `null` — подписи нет
 * (`idle` объясняется причиной блокировки, `done` — тостом и перезагрузкой).
 */
export function progressText(progress: UpdateProgress, currentVersion: string): string | null {
  switch (progress) {
    case 'running':
      return ru.platformSettingsUpdateRunning;
    case 'restarting':
      return ru.platformSettingsUpdateRestarting;
    case 'lost':
      return ru.platformSettingsUpdateLost(STATUS_COMMAND);
    case 'noop':
      return ru.platformSettingsUpdateNoop(currentVersion);
    case 'failed':
      return ru.platformSettingsUpdateFailed(currentVersion);
    default:
      return null;
  }
}

/** «Последнее обновление: 06.09, 04:12, 0.18.0 → 0.19.0, автоматически». */
export function formatLastRun(run: SelfUpdateRun | null): string | null {
  if (!run) return null;
  const when = new Date(run.startedAt).toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
  const pair = `${run.fromVersion} → ${run.toVersion}`;
  const trigger =
    run.trigger === 'auto'
      ? ru.platformSettingsUpdateTriggerAuto
      : ru.platformSettingsUpdateTriggerManual(run.actor);
  const how =
    run.result === 'failed' ? `${trigger}, ${ru.platformSettingsUpdateLastRunFailed}` : trigger;
  return ru.platformSettingsUpdateLastRun(when, pair, how);
}

/**
 * «проверено 3 ч назад» — грубый возраст последней проверки `releases/latest`.
 *
 * Именно грубый (`coarseAgeLabel`, часы и дни): точная минута рядом с номером
 * версии не значит ничего, а вот «сутки назад» — сигнал, что автопроверка
 * встала.
 */
export function checkedAgoText(checkedAt: string | undefined, nowMs: number): string | null {
  if (!checkedAt) return null;
  if (!Number.isFinite(Date.parse(checkedAt))) return null;
  return ru.platformSettingsUpdateCheckedAgo(coarseAgeLabel(checkedAt, nowMs));
}
