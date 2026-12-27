import type { MtlsStatus } from '@/api/auth';

/**
 * Что показывать про испытательное включение mTLS (F-10) — чистая функция.
 *
 * Состояний три, и они РАЗНЫЕ по тому, что человеку делать:
 *   * `none` — испытания нет, карточка ведёт себя как раньше;
 *   * `pending` — окно идёт: надо открыть панель по домену и подтвердить,
 *     осталось столько-то;
 *   * `expired` — окно вышло без подтверждения: гейт уже погашен, включать
 *     заново после того, как сертификат заработает.
 *
 * Почему это здесь, а не в `.tsx`: обратный отсчёт — арифметика с округлением,
 * а jsdom в `ui` не поднимается (инвариант 5 docs/map/ui.md). Ошибка в
 * округлении даёт «осталось 0 мин» в момент, когда ещё почти минута, — то есть
 * панель торопит человека, у которого TLS-рукопожатие и так может не пройти.
 */

export type MtlsTrialState = 'none' | 'pending' | 'expired';

export interface MtlsTrialView {
  state: MtlsTrialState;
  /** Заголовок баннера. Пустой при `none`. */
  title: string;
  /** Что делать. Пустой при `none`. */
  description: string;
  /** «9 мин 40 с» — пусто, когда отсчитывать нечего. */
  remainingLabel: string;
}

const EMPTY: MtlsTrialView = { state: 'none', title: '', description: '', remainingLabel: '' };

/**
 * «9 мин 40 с» / «40 с». Секунды округляются ВВЕРХ: показать 0, пока время
 * ещё есть, — значит соврать в сторону паники.
 */
export function formatRemaining(ms: number): string {
  if (ms <= 0) return '';
  const totalSec = Math.ceil(ms / 1000);
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return min > 0 ? `${min} мин ${sec} с` : `${sec} с`;
}

export function mtlsTrialView(status: MtlsStatus | undefined, now: number): MtlsTrialView {
  const trial = status?.trial;
  if (!status || !trial) return EMPTY;

  // Считаем от `until`, а не от присланного `remainingMs`: ответ мог прийти
  // минуту назад и с тех пор лежать в кэше react-query, а обратный отсчёт,
  // который стоит на месте, — это неверная информация в момент, когда цена
  // ошибки максимальна.
  const remainingMs = Math.max(0, trial.until - now);
  if (remainingMs === 0 || trial.expired) {
    return {
      state: 'expired',
      title: 'Проверка сертификата откачена',
      description:
        'Подтверждения не было, поэтому гейт выключился сам и панель снова открыта по паролю. Убедитесь, что сертификат установлен и браузер его предлагает, и включите проверку заново.',
      remainingLabel: '',
    };
  }

  return {
    state: 'pending',
    title: 'Испытательное включение — подтвердите доступ',
    description:
      'Проверка сертификата уже включена. Откройте панель в НОВОЙ вкладке по её домену через HTTPS, выберите сертификат и нажмите «Подтвердить». Не подтвердите — проверка выключится сама, и вы не останетесь заперты. Подтверждение через SSH-туннель не засчитывается: запрос идёт мимо Caddy и ничего не доказывает.',
    remainingLabel: formatRemaining(remainingMs),
  };
}
