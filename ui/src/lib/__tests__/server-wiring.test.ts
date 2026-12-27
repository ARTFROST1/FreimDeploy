import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ru } from '../../i18n';

/**
 * Сервер — единственная сущность без детальной страницы (спека
 * 2026-09-06-panel-ia, §1): `GET /api/servers/:id` существовал, `fetchServer`
 * лежал в клиенте, и их не звал никто, кроме заглушки витрины. Этот замок
 * стережёт, что страница появилась и её не разобрали обратно.
 */
const REPO = resolve(import.meta.dirname, '../../../..');
const code = (s: string) =>
  s
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
const read = (rel: string) => code(readFileSync(resolve(REPO, rel), 'utf8'));

const layout = read('ui/src/components/server-layout.tsx');
const router = read('ui/src/router.tsx');
const sidebar = read('ui/src/components/sidebar.tsx');
const palette = read('ui/src/components/command-palette.tsx');

function tabPaths(): string[] {
  const block = layout.slice(layout.indexOf('SERVER_TABS'), layout.indexOf('] as const'));
  return [...block.matchAll(/path: '([^']*)'/g)].map((m) => m[1]!);
}

describe('детальная страница сервера', () => {
  it('fetchServer наконец зовёт страница, а не только витрина', () => {
    expect(layout).toContain('fetchServer(');
  });
  it('вкладок три: Обзор, Домены, Настройки — и никаких бэкапов', () => {
    expect(tabPaths()).toEqual(['', '/domains', '/settings']);
    expect(layout.toLowerCase()).not.toContain('backup');
  });
  it('маршрут /servers/:id с детьми зарегистрирован', () => {
    const block = router.slice(
      router.indexOf("path: 'servers/:id'"),
      router.indexOf("path: 'cms'"),
    );
    expect(block).toContain('<ServerLayout />');
    expect(block).toContain('index: true');
    for (const p of tabPaths().filter(Boolean)) expect(block, p).toContain(`path: '${p.slice(1)}'`);
  });
  it('пункт «Серверы» активен на детальной странице', () => {
    expect(sidebar).toContain("location.pathname.startsWith('/servers')");
  });
  it('палитра ведёт на сервер, а не на список', () => {
    expect(palette).toMatch(/go\(`\/servers\/\$\{server\.id\}`\)/);
  });
  it('ключи словаря на месте', () => {
    const keys = [...layout.matchAll(/\bt\(\s*'([A-Za-z0-9_]+)'\s*\)/g)].map((m) => m[1]!);
    expect(keys.length).toBeGreaterThan(3);
    expect(keys.filter((k) => !(k in ru))).toEqual([]);
  });
});
