/**
 * 401 на странице входа обязан донести код ошибки.
 *
 * Регрессия, найденная на живом сервере: владелец включил второй фактор и
 * перестал попадать в панель. Панель писала «Неверный пароль» на ВЕРНЫЙ пароль,
 * поле для кода не появлялось, и войти было нельзя вообще — то есть включение
 * TOTP закрывало доступ насовсем.
 *
 * Причина: клиент перехватывал любой 401 и бросал голую `Error('Unauthorized')`,
 * не читая тело. Код `TOTP_REQUIRED` («пароль верный, нужен второй фактор») до
 * страницы входа не доходил, и она проваливалась в ветку по умолчанию.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { api } from '../client';

const realFetch = globalThis.fetch;

// jsdom в проекте нет, а клиенту от окружения нужен только `window.location`.
// Поэтому подменяем ровно его, а не тянем целый браузерный слой ради двух полей.
function on(pathname: string): void {
  (globalThis as { window?: unknown }).window = {
    location: { pathname, href: `http://localhost${pathname}` },
  };
}

function reply(status: number, body: unknown): void {
  globalThis.fetch = vi.fn().mockResolvedValue({
    status,
    json: async () => body,
  }) as unknown as typeof fetch;
}

describe('401 на странице входа', () => {
  beforeEach(() => on('/login'));
  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
  });

  it('доносит TOTP_REQUIRED, чтобы страница показала поле кода', async () => {
    reply(401, {
      success: false,
      error: { code: 'TOTP_REQUIRED', message: 'Введите 6-значный код' },
    });

    const err = await api
      .post('/api/auth/login', { password: 'x' })
      .then(() => null)
      .catch((e: Error & { code?: string }) => e);

    expect(err).toBeInstanceOf(Error);
    expect((err as Error & { code?: string }).code).toBe('TOTP_REQUIRED');
  });

  it('доносит TOTP_INVALID', async () => {
    reply(401, {
      success: false,
      error: { code: 'TOTP_INVALID', message: 'Неверный код подтверждения' },
    });

    const err = await api
      .post('/api/auth/login', { password: 'x', totpCode: '000000' })
      .then(() => null)
      .catch((e: Error & { code?: string }) => e);

    expect((err as Error & { code?: string }).code).toBe('TOTP_INVALID');
  });

  it('доносит UNAUTHORIZED, когда пароль действительно неверен', async () => {
    reply(401, { success: false, error: { code: 'UNAUTHORIZED', message: 'Неверный пароль' } });

    const err = await api
      .post('/api/auth/login', { password: 'wrong' })
      .then(() => null)
      .catch((e: Error & { code?: string }) => e);

    expect((err as Error & { code?: string }).code).toBe('UNAUTHORIZED');
  });
});

describe('401 на остальных страницах', () => {
  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
  });

  it('уводит на /login только по SESSION_EXPIRED', async () => {
    on('/projects');
    reply(401, { success: false, error: { code: 'SESSION_EXPIRED', message: 'Сессия истекла' } });

    await expect(api.post('/api/projects', {})).rejects.toThrow('Unauthorized');
    expect((globalThis as { window: { location: { href: string } } }).window.location.href).toBe(
      '/login',
    );
  });

  it('НЕ выкидывает из живой сессии на «неверный пароль» защищённого действия (B6/F-48)', async () => {
    // Отключение TOTP при неверном пароле отвечает 401 UNAUTHORIZED. Это НЕ
    // истёкшая сессия — редиректа быть не должно, ошибку показываем на месте.
    on('/security');
    (globalThis as { window: { location: { href: string } } }).window.location.href = '/security';
    reply(401, { success: false, error: { code: 'UNAUTHORIZED', message: 'Неверный пароль' } });

    const err = await api
      .post('/api/settings/totp/disable', { password: 'wrong' })
      .then(() => null)
      .catch((e: Error & { code?: string }) => e);

    expect((err as Error & { code?: string }).code).toBe('UNAUTHORIZED');
    expect((globalThis as { window: { location: { href: string } } }).window.location.href).toBe(
      '/security',
    );
  });
});
