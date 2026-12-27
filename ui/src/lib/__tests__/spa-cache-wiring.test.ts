import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * Замок на проводку кэша в панели. Тест читает исходник, а не поднимает
 * сервер: вопрос здесь — «подключено ли middleware ПЕРЕД serveStatic», и
 * отвечает на него порядок строк в файле, а не живой ответ.
 *
 * Порядок существен: в Hono `serveStatic` завершает ответ, и middleware,
 * поставленное после него, до заголовков уже не доберётся.
 */
const REPO = resolve(import.meta.dirname, '../../../..');
const SERVER_INDEX = readFileSync(resolve(REPO, 'server/src/index.ts'), 'utf8');

describe('Cache-Control статики панели', () => {
  it('панель импортирует общую политику, а не заводит свою', () => {
    expect(SERVER_INDEX).toContain("from '@fd/shared/http'");
    expect(SERVER_INDEX).toContain('spaCacheControl');
    expect(SERVER_INDEX).not.toContain('max-age=31536000');
  });

  it('middleware кэша стоит ПЕРЕД serveStatic', () => {
    const middleware = SERVER_INDEX.indexOf('spaCacheControl(c.req.path');
    const serveStatic = SERVER_INDEX.indexOf("serveStatic({ root: './ui/dist' })");
    expect(middleware).toBeGreaterThan(-1);
    expect(serveStatic).toBeGreaterThan(-1);
    expect(middleware).toBeLessThan(serveStatic);
  });
});
