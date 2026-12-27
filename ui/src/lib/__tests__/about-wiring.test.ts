import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ru } from '../../i18n';
import { BRAND_LINKS, BRAND_CONTACTS, activeBrandContacts } from '@fd/shared';

/**
 * Замок страницы «О программе».
 *
 * Читает `.tsx` ТЕКСТОМ по той же причине, что и соседние drift-guard'ы:
 * `ui/vitest.config.ts` не поднимает jsdom и берёт только `*.test.ts`
 * (инвариант 5 карты `docs/map/ui.md`) — рендерить компонент здесь нечем.
 *
 * Что именно стережётся, и почему это не «тест ради теста»: у страницы три
 * шва, каждый из которых ломается МОЛЧА, без падения сборки и без ошибки в
 * консоли.
 *   1. Пункт навигации ведёт по адресу, которого нет в роутере, — посетитель
 *      получает 404 вместо страницы.
 *   2. Разметка зовёт ключ, которого нет в словаре, — на экране `undefined`.
 *   3. Адреса на панели и на лендинге разъезжаются — два места зовут человека
 *      в разные точки, и никто этого не замечает, пока не кликнет.
 */

const REPO = resolve(import.meta.dirname, '../../../..');

/** Комментарии не в счёт: они по-русски и объясняют, ПОЧЕМУ так сделано. */
function code(source: string): string {
  return source
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
}

function read(rel: string): string {
  return code(readFileSync(resolve(REPO, rel), 'utf8'));
}

const about = read('ui/src/pages/about.tsx');
const router = read('ui/src/router.tsx');
const sidebar = read('ui/src/components/sidebar.tsx');
const palette = read('ui/src/components/command-palette.tsx');

const ROUTE = 'settings/about';

/** Ключи словаря, которые разметка реально зовёт: `t('key')` и `ru.key(`. */
function calledKeys(source: string): Set<string> {
  return new Set<string>([
    ...[...source.matchAll(/\bt\(\s*'([A-Za-z0-9_]+)'\s*\)/g)].map((m) => m[1] as string),
    ...[...source.matchAll(/\bru\.([A-Za-z0-9_]+)\s*\(/g)].map((m) => m[1] as string),
  ]);
}

describe('«О программе» — маршрут и навигация', () => {
  it('маршрут заведён в роутере', () => {
    expect(router).toContain(`path: 'about'`);
    expect(router).toContain('<AboutPage />');
  });

  it('«О программе» — вкладка оболочки настроек, а не пункт сайдбара', () => {
    const layout = read('ui/src/components/settings-layout.tsx');
    expect(layout).toContain("path: '/about'");
    expect(sidebar).not.toContain("to: '/settings/about'");
  });

  it('⌘K-палитра знает раздел под тем же именем, что и сайдбар', () => {
    // Конвенция набора `componentsNav*` (i18n/components.ts): палитра обязана
    // называть разделы ровно так же, как сайдбар, иначе поиск по подписи не
    // находит того, что видно слева.
    expect(palette).toContain(`to: '/${ROUTE}'`);
    expect(palette).toContain("t('componentsNavAbout')");
  });

  it('версия в подвале сайдбара кликабельна и ведёт сюда же', () => {
    expect(sidebar).toContain('componentsSidebarVersionTitle');
    expect(ru.componentsSidebarVersionTitle('0.15.0')).toContain('0.15.0');
  });
});

describe('«О программе» — подписи', () => {
  it('каждый ключ, который зовёт разметка, есть в словаре', () => {
    const missing = [...calledKeys(about)].filter((key) => !(key in ru));
    expect(missing).toEqual([]);
  });

  it('ключей у страницы не ноль — иначе тест выше проходит на пустом месте', () => {
    expect(calledKeys(about).size).toBeGreaterThan(10);
  });

  it('подписи объясняют, что это за экран', () => {
    expect(ru.platformAboutTitle).toBe('О программе');
    expect(ru.platformAboutSubtitle).toContain('Версия');
  });

  it('карточка продукта не повторяет версию из секции обновлений', () => {
    expect(about).not.toContain('fetchSystemMetrics');
    expect(about).not.toContain('platformAboutVersion');
    expect(about).not.toContain("queryKey: ['system']");
  });

  it('Node и ОС живут в одном месте — на «Платформе», не здесь', () => {
    expect(about).not.toContain('nodeVersion');
    expect(read('ui/src/components/settings-server-section.tsx')).toContain('nodeVersion');
  });
});

describe('«О программе» — адреса', () => {
  it('ссылки берутся из констант, а не вписаны в разметку руками', () => {
    // Захардкоженный адрес переживёт правку константы и молча уведёт не туда.
    expect(about).toContain('BRAND_LINKS');
    expect(about).not.toMatch(/https:\/\/github\.com\//);
    expect(about).not.toMatch(/https:\/\/t\.me\//);
  });

  it('все адреса — https и без завершающего мусора', () => {
    for (const url of [...Object.values(BRAND_LINKS), ...Object.values(BRAND_CONTACTS)]) {
      if (!url) continue;
      expect(url).toMatch(/^https:\/\/[^\s"'<>]+$/);
    }
  });

  it('пустой контакт не попадает в отрисовку', () => {
    // Пустая строка = «ссылки нет», а не «кнопка в никуда».
    for (const [, url] of activeBrandContacts()) expect(url).not.toBe('');
  });

  it('панель и лендинг зовут в одни и те же места', () => {
    // Лендинг — отдельный пакет, в `@fd/shared` он не ходит, поэтому адреса
    // ОСОЗНАННО задублированы (см. доккоммент BRAND_LINKS). Осознанный дубль
    // без замка — это просто дубль, который разъедется на первой же правке.
    const site = readFileSync(resolve(REPO, 'landing/site/src/config/site.ts'), 'utf8');
    expect(site).toContain(BRAND_LINKS.repo);
    for (const [, url] of activeBrandContacts()) expect(site).toContain(url);
  });

  it('репозитории названы по бренду — каталог на диске остаётся прежним', () => {
    // Публичные зеркала человек видит и набирает руками, поэтому они
    // `Freim*`. Путь на диске (`FrostDeploy`) — не бренд и здесь не при чём;
    // если он просочился в ссылку, значит кто-то перепутал две сущности.
    for (const url of Object.values(BRAND_LINKS)) {
      expect(url.toLowerCase()).not.toContain('frostdeploy-core');
    }
  });
});
