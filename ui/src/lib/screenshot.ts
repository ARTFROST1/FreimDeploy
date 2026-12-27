/**
 * Превью проекта — чистая половина карточки «Продакшн» (ROADMAP §3.12).
 *
 * Здесь живёт РЕШЕНИЕ «что показать», а `ui/src/components/production-preview.tsx`
 * это решение только рисует. Разделение не ради красоты: `ui/vitest.config.ts`
 * не поднимает jsdom и берёт только `*.test.ts` (инвариант 5 карты
 * `docs/map/ui.md`), поэтому логика, оставленная в `.tsx`, не проверяется
 * ничем — а решать тут есть что: у карточки шесть различимых состояний, и
 * половина из них — про то, чему НЕ верить.
 *
 * ГЛАВНОЕ ПРАВИЛО ЗОНЫ. Съёмка — best-effort (шапка
 * `packages/shared/src/constants/screenshot.ts`): браузера на хосте панели
 * может не быть вовсе, и это ШТАТНОЕ состояние. Поэтому «нет кадра» здесь
 * нигде не считается ошибкой, а кнопка съёмки существует ровно тогда, когда
 * съёмка вообще возможна, — кнопка, которая всегда падает, хуже отсутствующей.
 */

/**
 * Ответ маршрута состояния превью. Форма повторяет строку
 * `project_screenshots` (`packages/db/src/schema/project-screenshots.ts`)
 * минус байты, плюс один признак, которого в строке нет и быть не может:
 * `supported` — это свойство ХОСТА панели (нашёлся ли браузер), а не проекта.
 *
 * Все поля читаются как «неизвестно», если их нет: панель из dist бывает
 * новее бэкенда (обновление ставится архивом), и старый сервер обязан
 * деградировать в заглушку, а не в аварию.
 */
export interface ScreenshotStatus {
  /** Когда снят ЛЕЖАЩИЙ сейчас кадр; null — кадра нет. */
  capturedAt: string | null;
  /** Вьюпорт съёмки — по нему решается, вписывать кадр или обрезать. */
  width: number | null;
  height: number | null;
  /** Последняя НЕУДАЧНАЯ попытка. Удачный кадр она не затирает. */
  failedAt: string | null;
  failure: string | null;
  /** Нашёлся ли на хосте панели браузер. `false` — съёмки не будет никогда. */
  supported: boolean;
}

/**
 * Код отказа «слот занят» (`429` от `POST /:id/screenshot`).
 *
 * Съёмка идёт по одной на панель: каждая поднимает полноценный браузер на
 * хосте, который в базовой поставке имеет гигабайт памяти. Второй запрос
 * получает честное «занято», а не очередь — очередь на такой ресурс это тот же
 * DoS с задержкой (см. `server/src/services/screenshot-service.ts`).
 *
 * Ветка отдельная, потому что это ЕДИНСТВЕННЫЙ отказ маршрута, при котором
 * НИЧЕГО НЕ СЛОМАЛОСЬ: съёмка просто не начиналась. Все остальные исходы —
 * включая «сайт не открылся» и «браузера нет» — приезжают кодом 200 с
 * состоянием, потому что описывают СОСТОЯНИЕ превью, ради которого панель и
 * пришла. Показать «занято» тем же красным тостом, что и настоящую поломку,
 * значит послать владельца чинить то, что исправно.
 */
export const SCREENSHOT_BUSY_CODE = 'SCREENSHOT_BUSY';

/**
 * Отказ ли это «занято». `ui/src/api/client.ts` кладёт код сервера в
 * `Error.code`; чего-то другого — считаем настоящей ошибкой (политика
 * «запрещено, если не доказано обратное»: лишний красный тост честнее
 * проглоченной поломки).
 */
export function isScreenshotBusy(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  return (err as { code?: unknown }).code === SCREENSHOT_BUSY_CODE;
}

/** Как вписать кадр в рамку 16:10 карточки. */
export type ScreenshotFit = 'cover' | 'contain';

export interface ScreenshotView {
  /** Есть что показать вместо фирменной заглушки. */
  frame: boolean;
  fit: ScreenshotFit;
  /** Метка съёмки лежащего кадра — для подписи возраста; null, если кадра нет. */
  capturedAt: string | null;
  /** Кадр снят ДО последнего удачного деплоя, то есть показывает прошлый сайт. */
  stale: boolean;
  /** Последняя попытка съёмки провалилась — то, что видно, старше этой попытки. */
  failed: boolean;
  /** Текст причины от сервера; показывается как есть (инвариант 12). */
  failure: string | null;
  /** Показывать ли кнопку «обновить превью». */
  canCapture: boolean;
}

/** Рамка карточки — 16:10, ровно вьюпорт съёмки 1280×800. */
const FRAME_RATIO = 16 / 10;

/**
 * Допуск по пропорции. 8% — это разница между 16:10 и 16:9 (1.6 против 1.78,
 * то есть 11%): кадр с ноутбучного вьюпорта обрезается по краям незаметно, а
 * кадр ЧУЖОЙ пропорции обязан вписаться целиком. Иначе панель растянет старый
 * кадр под новую рамку и покажет сайт, которого не было (`width`/`height` в
 * схеме заведены ровно для этого).
 */
const RATIO_TOLERANCE = 0.08;

function fitFor(width: number | null, height: number | null): ScreenshotFit {
  if (!width || !height || width <= 0 || height <= 0) return 'cover';
  const ratio = width / height;
  return Math.abs(ratio - FRAME_RATIO) / FRAME_RATIO > RATIO_TOLERANCE ? 'contain' : 'cover';
}

/** Метка времени, которой можно верить; иначе null — «не знаем». */
function at(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Что показывает карточка.
 *
 * `status` = `null`/`undefined` — маршрут ещё не ответил ИЛИ его на этом
 * бэкенде нет: оба случая дают ровно сегодняшнюю заглушку и ни одной кнопки.
 * Это не обеднение, а единственный честный ответ: панель не знает ни про
 * кадр, ни про то, умеет ли этот сервер снимать.
 *
 * `lastSuccessAt` — финиш последнего УДАЧНОГО деплоя. Обе метки серверные и
 * писаны одним control plane, поэтому их можно вычитать друг из друга —
 * инвариант 9 запрещает мешать серверное время с `Date.now()` браузера, а не
 * сравнивать две серверные метки между собой. Возраст кадра «по часам
 * браузера» тут был бы прямо вреден: на панели без NTP расхождение доходило
 * до двух минут, и свежий кадр объявлялся бы устаревшим.
 */
export function screenshotView(
  status: ScreenshotStatus | null | undefined,
  opts: { lastSuccessAt?: string | null; allowed: boolean },
): ScreenshotView {
  if (!status) {
    return {
      frame: false,
      fit: 'cover',
      capturedAt: null,
      stale: false,
      failed: false,
      failure: null,
      canCapture: false,
    };
  }

  const captured = at(status.capturedAt);
  const failedAt = at(status.failedAt);
  const deployed = at(opts.lastSuccessAt);

  /**
   * Провал засчитывается только тогда, когда он НОВЕЕ лежащего кадра.
   *
   * Схема хранит `failed_at` рядом с байтами и не обещает чистить его при
   * удачной съёмке. Читать голое «поле не пустое» значило бы навсегда
   * подписать «съёмка сломалась» под кадром, снятым уже ПОСЛЕ починки.
   */
  const failed = failedAt !== null && (captured === null || failedAt > captured);

  return {
    frame: captured !== null,
    fit: fitFor(status.width, status.height),
    capturedAt: captured !== null ? status.capturedAt : null,
    stale: captured !== null && deployed !== null && deployed > captured,
    failed,
    failure: failed ? (status.failure ?? null) : null,
    canCapture: opts.allowed && status.supported === true,
  };
}

/**
 * Финиш последнего УДАЧНОГО деплоя — вторая метка для сравнения выше.
 *
 * Берётся из уже загруженного кэша страницы (ключ `['deployments', id]`),
 * своего запроса карточка не делает. Неудачные деплои не считаются намеренно:
 * упавший деплой не меняет живой сайт (релиз атомарный, симлинк не
 * переключается), значит и кадр он устаревшим не делает.
 */
export function lastSuccessfulDeployAt(
  deployments: readonly { status: string; finishedAt: string | null }[] | null | undefined,
): string | null {
  let best: string | null = null;
  let bestMs = -Infinity;
  for (const d of deployments ?? []) {
    if (d.status !== 'success') continue;
    const ms = at(d.finishedAt);
    if (ms === null || ms <= bestMs) continue;
    bestMs = ms;
    best = d.finishedAt;
  }
  return best;
}
