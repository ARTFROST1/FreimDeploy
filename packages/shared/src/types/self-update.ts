/** Состояние systemd-юнита `fd-selfupdate.service` на хосте панели. */
export type SelfUpdateUnitState = 'missing' | 'idle' | 'running' | 'failed';

/** Почему кнопка «Обновить» недоступна. */
export type SelfUpdateBlockedReason =
  | 'dev'
  | 'no_update'
  | 'unit_missing'
  | 'running'
  | 'queue_busy';

/** Кто запустил прогон — человек из панели или планировщик ночного окна. */
export type SelfUpdateTrigger = 'manual' | 'auto';

/** Итог одного прогона обновления. */
export type SelfUpdateRunResult = 'pending' | 'success' | 'failed' | 'noop';

/** Запись об одном прогоне `frostdeploy update` — ручном или автоматическом. */
export interface SelfUpdateRun {
  startedAt: string;
  fromVersion: string;
  toVersion: string;
  trigger: SelfUpdateTrigger;
  actor?: string;
  result: SelfUpdateRunResult;
  finishedAt?: string;
  notifiedAt?: string;
  /**
   * Почему прогон провалился ДО того, как что-либо началось: `systemctl start`
   * не прошёл (sudoers разъехался, юнит замаскирован). Заполняется только в
   * этой ветке — у провала САМОГО обновления причина живёт в журнале юнита, а
   * не здесь. Отличает «откатились с новой версии» от «даже не стартовали»:
   * `buildPanelUpdateText` в этом случае не обещает отката, которого не было.
   */
  error?: string;
}

/** Последняя проверка `releases/latest` — версия из сети, не с диска. */
export interface SelfUpdateLatest {
  version: string | null;
  tag?: string;
  checkedAt: string;
  etag?: string;
  error?: string;
}

/** Сводка для карточки самообновления в панели. */
export interface SelfUpdateStatus {
  currentVersion: string;
  latest: SelfUpdateLatest | null;
  updateAvailable: boolean;
  /** `'missing'` — юнита нет на хосте: обновите один раз вручную. */
  unit: SelfUpdateUnitState;
  queueBusy: boolean;
  canStart: boolean;
  blockedReason: SelfUpdateBlockedReason | null;
  auto: { enabled: boolean; windowStartHour: number; windowEndHour: number };
  /** `result: 'noop'` — CLI ответил «Already on X»: обновлять было нечего. */
  lastRun: SelfUpdateRun | null;
}
