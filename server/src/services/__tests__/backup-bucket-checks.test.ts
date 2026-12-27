import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { checkBucket } from '../backup-bucket-checks.js';
import type { S3ProvisionCreds } from '../backup-provision.js';

/**
 * §6.22 п.1: Object Lock GOVERNANCE на 25 дней владелец включил РУКАМИ
 * 2026-09-02, и в коде его не было вовсе — «включено» проверялось памятью и
 * строкой runbook'а. Панель эти настройки не включает (решение и его причины —
 * в шапке проверяемого модуля), но обязана уметь сказать правду.
 *
 * Главная ценность модуля — ТРИ состояния, а не два. «Не смогли спросить» и
 * «выключено» это разные факты: показать первое как второе значит поднять
 * ложную тревогу, а наоборот — усыпить.
 */
const CREDS: S3ProvisionCreds = {
  endpoint: 'https://s3.example.test',
  region: 'ru-central-1',
  bucket: 'fd-backups-srv-7',
  accessKey: 'key',
  secretKey: 'secret',
};

let fetchSpy: { mockRestore: () => void } | undefined;

/** Отвечает по подстроке в URL: `?versioning` и `?object-lock`. */
function mockResponses(map: { versioning?: [number, string]; lock?: [number, string] }): void {
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(((input: RequestInfo | URL) => {
    // aws4fetch подписывает запрос и зовёт fetch с ОБЪЕКТОМ Request, а не со
    // строкой: `String(request)` даёт «[object Request]», и подстановка по
    // подстроке молча отвечала бы одним и тем же на оба запроса.
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const pair = url.includes('object-lock') ? map.lock : map.versioning;
    if (!pair) return Promise.reject(new Error('network unreachable'));
    const [status, body] = pair;
    return Promise.resolve(new Response(body, { status }));
  }) as typeof fetch);
}

beforeEach(() => {
  vi.restoreAllMocks();
});

afterEach(() => {
  fetchSpy?.mockRestore();
});

const byKey = (r: Awaited<ReturnType<typeof checkBucket>>, key: string) =>
  r.checks.find((c) => c.key === key)!;

describe('checkBucket', () => {
  it('читает включённые версионирование и Object Lock с режимом и сроком', async () => {
    mockResponses({
      versioning: [
        200,
        '<VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>',
      ],
      lock: [
        200,
        '<ObjectLockConfiguration><ObjectLockEnabled>Enabled</ObjectLockEnabled>' +
          '<Rule><DefaultRetention><Mode>GOVERNANCE</Mode><Days>25</Days></DefaultRetention></Rule>' +
          '</ObjectLockConfiguration>',
      ],
    });

    const result = await checkBucket(CREDS);

    expect(result.bucket).toBe('fd-backups-srv-7');
    expect(byKey(result, 'versioning')).toMatchObject({ state: 'on', detail: 'Enabled' });
    expect(byKey(result, 'object_lock')).toMatchObject({
      state: 'on',
      detail: 'GOVERNANCE, 25 дн.',
    });
  });

  it('404 на object-lock — твёрдое «выключено», а не сбой', async () => {
    mockResponses({
      versioning: [200, '<VersioningConfiguration/>'],
      lock: [404, '<Error><Code>ObjectLockConfigurationNotFoundError</Code></Error>'],
    });

    const result = await checkBucket(CREDS);

    expect(byKey(result, 'object_lock').state).toBe('off');
    // Пустой ответ версионирования — тоже «выключено»: ручка ответила, ей
    // просто нечего сказать.
    expect(byKey(result, 'versioning').state).toBe('off');
  });

  it('Object Lock БЕЗ правила удержания — не зелёная галочка', async () => {
    mockResponses({
      versioning: [
        200,
        '<VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>',
      ],
      lock: [
        200,
        '<ObjectLockConfiguration><ObjectLockEnabled>Enabled</ObjectLockEnabled></ObjectLockConfiguration>',
      ],
    });

    const result = await checkBucket(CREDS);

    // Включённый Object Lock без default retention не защищает ничего: каждый
    // объект пришлось бы запирать отдельно.
    expect(byKey(result, 'object_lock')).toMatchObject({
      state: 'off',
      detail: 'включён, но без правила удержания по умолчанию',
    });
  });

  it('403 (нет права) — «не ответил», а НЕ «выключено»', async () => {
    mockResponses({
      versioning: [403, '<Error><Code>AccessDenied</Code></Error>'],
      lock: [403, '<Error><Code>AccessDenied</Code></Error>'],
    });

    const result = await checkBucket(CREDS);

    expect(byKey(result, 'versioning').state).toBe('unknown');
    expect(byKey(result, 'object_lock').state).toBe('unknown');
  });

  it('сетевой отказ не роняет чек-лист: это сведение, а не операция', async () => {
    mockResponses({});

    const result = await checkBucket(CREDS);

    expect(result.checks).toHaveLength(2);
    expect(result.checks.every((c) => c.state === 'unknown')).toBe(true);
    expect(byKey(result, 'versioning').detail).toMatch(/network unreachable/);
  });
});
