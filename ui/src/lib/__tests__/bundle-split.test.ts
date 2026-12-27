import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * Замок на дробление бандла. До волны все 23 страницы импортировались в
 * роутер статически, и вся панель ехала одним чанком 1.6 МБ — на экран
 * логина в том числе, где не используется 71 % этого кода.
 *
 * Тест читает исходники, а не собирает: сборка в юнит-тесте стоила бы
 * десятки секунд на каждом прогоне, а вопрос здесь синтаксический —
 * «ленивые ли импорты страниц».
 *
 * Исключение (задача 8а волны, замер 07.09.2026): `/login` и `/not-found`
 * возвращены в статический импорт. Причина — не единообразие, а холодный
 * путь: `/` → AuthGuard → редирект на `/login` ВСЕГДА идёт первым, и с
 * ленивым импортом это добавляло отдельный round trip за чанком логина
 * ПОСЛЕ редиректа (аудит Lighthouse `redirects` — 3010 мс из 3.5 с LCP).
 * Чанк логина весит 2203 байта gzip — дешевле round trip'а за ним. `setup`
 * и `welcome-github` — редкие экраны первого запуска, остаются ленивыми.
 * Список ниже — именно эти два исключения, не больше: возврат остальных
 * страниц в статику должен по-прежнему валить тест.
 */
const REPO = resolve(import.meta.dirname, '../../../..');
const ROUTER = readFileSync(resolve(REPO, 'ui/src/router.tsx'), 'utf8');
const VITE_CONFIG = readFileSync(resolve(REPO, 'ui/vite.config.ts'), 'utf8');

const STATIC_PAGE_IMPORT_EXCEPTIONS = new Set(['login', 'not-found']);

describe('дробление бандла панели', () => {
  it('страницы импортируются лениво, кроме именованных исключений', () => {
    const staticPageImports = [
      ...ROUTER.matchAll(/^import\s+\w+\s+from\s+'\.\/pages\/([\w-]+)'/gm),
    ].map((m) => m[1]);
    expect(new Set(staticPageImports)).toEqual(STATIC_PAGE_IMPORT_EXCEPTIONS);
    expect(ROUTER).toContain('lazy(');
  });

  it('роутер оборачивает ленивые элементы в Suspense', () => {
    expect(ROUTER).toContain('Suspense');
  });

  it('recharts вынесен в отдельный чанк и не едет на логин', () => {
    expect(VITE_CONFIG).toContain('manualChunks');
    expect(VITE_CONFIG).toContain('recharts');
  });
});
