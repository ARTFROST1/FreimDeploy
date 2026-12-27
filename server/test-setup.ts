/**
 * Серверные тесты не ходят в сеть за DNS.
 *
 * НАЙДЕНО 2026-08-31. Три файла набора молча делали настоящие DNS-запросы:
 *
 *   - `services/__tests__/proxy-service.test.ts` — describe называется
 *     «macOS stub», но заглушена там только платформа (ради
 *     getRoutes/getServerIp/checkSslStatus), а `verifyDns` честно резолвил
 *     `example.com` через публичные DNS;
 *   - `__tests__/e2e/deploy.test.ts` и
 *     `routes/__tests__/projects-addresses-route.test.ts` — оба дёргают
 *     `GET /api/projects/:id/addresses`, а тот вызывает
 *     `verifyDns(platform, serverIp)` (routes/projects.ts). На macOS
 *     `getServerIp` возвращает 127.0.0.1, то есть ветка достижима ВСЕГДА.
 *
 * Почему это важнее, чем «иногда красный прогон». Тест, зависящий от чужой
 * сети, врёт обоими исходами: он зелен, когда канал быстрый, и красен, когда
 * медленный, и ни в том, ни в другом случае ничего не сообщает о проверяемой
 * логике. Замер на машине владельца в день находки: один resolve4 —
 * **7,45 секунды** при таймауте vitest в 5. Тот же класс, что CMS-F19 и
 * CMS-F32: проверка отвечает по обстоятельствам, а не по коду.
 *
 * Заглушка отвечает ENOTFOUND — «записи нет». Это честный исход для доменов,
 * которые в тестах и не должны резолвиться (`example.com`, `shop.example.com`,
 * платформенные адреса выдуманных проектов). Тесту, которому понадобится
 * УСПЕШНЫЙ резолв, следует подменить `verifyDns` у себя, а не возвращать сюда
 * живую сеть.
 */
import { vi } from 'vitest';

vi.mock('node:dns/promises', () => {
  const notFound = (): Promise<string[]> => {
    const err: NodeJS.ErrnoException = new Error('queryA ENOTFOUND');
    err.code = 'ENOTFOUND';
    return Promise.reject(err);
  };
  class Resolver {
    setServers(): void {}
    resolve4(): Promise<string[]> {
      return notFound();
    }
  }
  return { Resolver, resolve4: notFound, default: { Resolver, resolve4: notFound } };
});
