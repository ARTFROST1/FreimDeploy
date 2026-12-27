import { api } from './client';
import type { SelfUpdateStatus, SystemMetrics } from '@fd/shared';

export function fetchSystemMetrics() {
  return api.get<SystemMetrics>('/api/system');
}

export function fetchServiceLogs(serviceName: string, lines = 200) {
  return api.get<{ logs: string[] }>(`/api/system/logs/${serviceName}?lines=${lines}`);
}

/* ─────────────────── самообновление панели (спека §4.6) ─────────────── */

/**
 * Сводка карточки «Обновления»: что стоит, что вышло, можно ли жать кнопку.
 *
 * Дёшево и локально — `systemctl show` плюс кэш последней проверки в KV;
 * GitHub этот роут не трогает, поэтому его не жалко опрашивать раз в минуту
 * из карточки и из подвала сайдбара (ключ запроса общий — `['self-update']`).
 *
 * `retries: 0` — единственный запрос панели, которому отсутствие сервера НЕ
 * ошибка: во время самообновления панель перезапускается специально, и
 * карточка читает падающий опрос как «перезапускается». Ретраи с тостом «Нет
 * связи с сервером» тут врали бы про штатный рестарт (см. `api/client.ts`).
 */
export function fetchSelfUpdateStatus() {
  return api.get<SelfUpdateStatus>('/api/system/update', { retries: 0 });
}

/** Свежий опрос `releases/latest` мимо кэша — по кнопке «Проверить». */
export function checkSelfUpdate() {
  return api.post<SelfUpdateStatus>('/api/system/update/check');
}

/**
 * Попросить systemd обновить панель. Ответ — 202 и тот же статус: старт
 * запрошен, результат ещё неизвестен. Отказ приходит 409 с русским
 * `message` — его и показывает `mutationErrorText`.
 */
export function startSelfUpdate() {
  return api.post<SelfUpdateStatus>('/api/system/update');
}

/** Журнал `fd-selfupdate.service` — для раскрывающейся области под ошибкой. */
export function fetchSelfUpdateLog(lines = 200) {
  return api.get<{ lines: string[] }>(`/api/system/update/log?lines=${lines}`);
}
