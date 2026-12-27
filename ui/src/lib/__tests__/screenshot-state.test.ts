import { describe, expect, it } from 'vitest';

import {
  isScreenshotBusy,
  lastSuccessfulDeployAt,
  screenshotView,
  SCREENSHOT_BUSY_CODE,
  type ScreenshotStatus,
} from '../screenshot';

/**
 * Чистая половина карточки «Продакшн» (ROADMAP §3.12).
 *
 * Проверяется не «рисуется ли картинка», а то, из-за чего превью врёт: кадр
 * от прошлой недели, выданный за нынешний сайт; провал съёмки, стёрший из
 * виду ещё живой кадр; кнопка, которой на этом хосте нечем работать.
 */

const FRESH = '2026-09-04T10:00:00.000Z';

function status(patch: Partial<ScreenshotStatus> = {}): ScreenshotStatus {
  return {
    capturedAt: FRESH,
    width: 1280,
    height: 800,
    failedAt: null,
    failure: null,
    supported: true,
    ...patch,
  };
}

describe('screenshotView — нет ответа маршрута', () => {
  it('без состояния карточка остаётся заглушкой и не предлагает съёмку', () => {
    for (const missing of [null, undefined]) {
      const view = screenshotView(missing, { allowed: true });
      expect(view.frame).toBe(false);
      expect(view.canCapture).toBe(false);
      expect(view.failed).toBe(false);
      expect(view.stale).toBe(false);
    }
  });

  it('старый бэкенд без маршрута — это НЕ ошибка на экране', () => {
    // Отказ приходит сюда неотличимо от «ещё не загрузилось», и оба обязаны
    // дать дофиксовое поведение: заглушка, ни красного, ни кнопки.
    const view = screenshotView(undefined, { allowed: true, lastSuccessAt: FRESH });
    expect(view.failure).toBeNull();
    expect(view.capturedAt).toBeNull();
  });
});

describe('screenshotView — права и поддержка съёмки', () => {
  it('кнопки нет, если браузера на хосте нет, — даже у владельца', () => {
    expect(screenshotView(status({ supported: false }), { allowed: true }).canCapture).toBe(false);
  });

  it('кнопки нет без права manage_projects — даже когда съёмка поддержана', () => {
    expect(screenshotView(status(), { allowed: false }).canCapture).toBe(false);
  });

  it('кнопка есть только при совпадении обоих условий', () => {
    expect(screenshotView(status(), { allowed: true }).canCapture).toBe(true);
  });

  it('поддержка проверяется строго: отсутствующее поле — это не «да»', () => {
    const legacy = { ...status(), supported: undefined } as unknown as ScreenshotStatus;
    expect(screenshotView(legacy, { allowed: true }).canCapture).toBe(false);
  });
});

describe('screenshotView — устаревший кадр', () => {
  it('кадр старше последнего удачного деплоя помечен устаревшим', () => {
    const view = screenshotView(status({ capturedAt: '2026-09-01T10:00:00.000Z' }), {
      allowed: true,
      lastSuccessAt: '2026-09-03T10:00:00.000Z',
    });
    expect(view.frame).toBe(true);
    expect(view.stale).toBe(true);
  });

  it('кадр после деплоя устаревшим не считается', () => {
    const view = screenshotView(status({ capturedAt: '2026-09-03T12:00:00.000Z' }), {
      allowed: true,
      lastSuccessAt: '2026-09-03T10:00:00.000Z',
    });
    expect(view.stale).toBe(false);
  });

  it('без метки деплоя устаревание не заявляется — молчание честнее догадки', () => {
    // Кэш `['deployments', id]` может быть ещё пуст: карточка рисуется раньше,
    // чем приходит список деплоев.
    expect(screenshotView(status(), { allowed: true }).stale).toBe(false);
    expect(screenshotView(status(), { allowed: true, lastSuccessAt: null }).stale).toBe(false);
    expect(screenshotView(status(), { allowed: true, lastSuccessAt: 'мусор' }).stale).toBe(false);
  });

  it('устаревшим бывает только существующий кадр', () => {
    const view = screenshotView(status({ capturedAt: null }), {
      allowed: true,
      lastSuccessAt: FRESH,
    });
    expect(view.frame).toBe(false);
    expect(view.stale).toBe(false);
  });
});

describe('screenshotView — провал съёмки', () => {
  it('провал ПОЗЖЕ кадра: кадр остаётся, но помечен', () => {
    const view = screenshotView(
      status({
        capturedAt: '2026-09-02T10:00:00.000Z',
        failedAt: '2026-09-03T22:00:00.000Z',
        failure: 'Страница не ответила за 20 с',
      }),
      { allowed: true },
    );
    expect(view.frame).toBe(true);
    expect(view.failed).toBe(true);
    expect(view.failure).toBe('Страница не ответила за 20 с');
  });

  it('провал РАНЬШЕ кадра не считается: съёмку уже починили', () => {
    // Схема не обещает чистить `failed_at` на удачной съёмке, и голое «поле
    // не пустое» подписало бы «сломалось» под свежим кадром навсегда.
    const view = screenshotView(
      status({
        capturedAt: '2026-09-04T10:00:00.000Z',
        failedAt: '2026-09-01T10:00:00.000Z',
        failure: 'Страница не ответила за 20 с',
      }),
      { allowed: true },
    );
    expect(view.failed).toBe(false);
    expect(view.failure).toBeNull();
  });

  it('провал без единого удачного кадра — тоже провал', () => {
    const view = screenshotView(
      status({ capturedAt: null, failedAt: '2026-09-01T10:00:00.000Z', failure: 'Нет браузера' }),
      { allowed: true },
    );
    expect(view.frame).toBe(false);
    expect(view.failed).toBe(true);
  });
});

describe('screenshotView — пропорция кадра', () => {
  it('родной вьюпорт съёмки обрезается по краям', () => {
    expect(screenshotView(status({ width: 1280, height: 800 }), { allowed: true }).fit).toBe(
      'cover',
    );
  });

  it('кадр ЧУЖОЙ пропорции вписывается целиком, а не растягивается', () => {
    // Ровно то, ради чего в схеме заведены `width`/`height`: старый кадр под
    // новой рамкой показал бы сайт, которого не было.
    expect(screenshotView(status({ width: 1280, height: 720 }), { allowed: true }).fit).toBe(
      'contain',
    );
    expect(screenshotView(status({ width: 800, height: 1280 }), { allowed: true }).fit).toBe(
      'contain',
    );
  });

  it('без размеров кадр обрезается — старые строки не ломают вид', () => {
    expect(screenshotView(status({ width: null, height: null }), { allowed: true }).fit).toBe(
      'cover',
    );
    expect(screenshotView(status({ width: 0, height: 0 }), { allowed: true }).fit).toBe('cover');
  });
});

describe('lastSuccessfulDeployAt', () => {
  it('берёт самый поздний УДАЧНЫЙ финиш', () => {
    expect(
      lastSuccessfulDeployAt([
        { status: 'success', finishedAt: '2026-09-01T10:00:00.000Z' },
        { status: 'success', finishedAt: '2026-09-03T10:00:00.000Z' },
        { status: 'success', finishedAt: '2026-09-02T10:00:00.000Z' },
      ]),
    ).toBe('2026-09-03T10:00:00.000Z');
  });

  it('упавший деплой живой сайт не меняет — и кадр не устаревает', () => {
    // Релиз атомарный: на провале симлинк не переключается.
    expect(
      lastSuccessfulDeployAt([
        { status: 'failed', finishedAt: '2026-09-04T10:00:00.000Z' },
        { status: 'success', finishedAt: '2026-09-01T10:00:00.000Z' },
      ]),
    ).toBe('2026-09-01T10:00:00.000Z');
  });

  it('незавершённый и пустой список дают null', () => {
    expect(lastSuccessfulDeployAt([{ status: 'building', finishedAt: null }])).toBeNull();
    expect(lastSuccessfulDeployAt([{ status: 'success', finishedAt: null }])).toBeNull();
    expect(lastSuccessfulDeployAt([])).toBeNull();
    expect(lastSuccessfulDeployAt(null)).toBeNull();
    expect(lastSuccessfulDeployAt(undefined)).toBeNull();
  });
});

describe('isScreenshotBusy — единственный отказ, при котором ничего не сломалось', () => {
  /** Так отказ приезжает из `ui/src/api/client.ts`: код сервера в `Error.code`. */
  const apiError = (code: string, status: number) =>
    Object.assign(new Error('Панель уже снимает превью — дождитесь окончания'), { code, status });

  it('429 SCREENSHOT_BUSY опознаётся', () => {
    expect(isScreenshotBusy(apiError(SCREENSHOT_BUSY_CODE, 429))).toBe(true);
  });

  it('настоящая поломка НЕ выдаётся за «занято»', () => {
    // Проглотить поломку хуже, чем показать лишний красный тост: «занято»
    // владелец переждёт, а сломанную съёмку — нет.
    expect(isScreenshotBusy(apiError('INTERNAL_ERROR', 500))).toBe(false);
    expect(isScreenshotBusy(apiError('NOT_FOUND', 404))).toBe(false);
    expect(isScreenshotBusy(new Error('Ошибка сети'))).toBe(false);
  });

  it('не падает на мусоре вместо ошибки', () => {
    expect(isScreenshotBusy(null)).toBe(false);
    expect(isScreenshotBusy(undefined)).toBe(false);
    expect(isScreenshotBusy('SCREENSHOT_BUSY')).toBe(false);
    expect(isScreenshotBusy({ code: 429 })).toBe(false);
  });

  it('код совпадает с тем, что отдаёт маршрут', () => {
    // Разъедутся — «занято» поедет красным тостом, и никакой тест этого не
    // заметит: обе стороны останутся правы по-своему.
    expect(SCREENSHOT_BUSY_CODE).toBe('SCREENSHOT_BUSY');
  });
});
