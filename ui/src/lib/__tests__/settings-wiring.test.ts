import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ru } from '../../i18n';

/**
 * Замок навигации настроек (спека 2026-09-06-panel-ia, §3.2 и ловушки 2–4).
 *
 * Читает `.tsx` ТЕКСТОМ — `ui/vitest.config.ts` не поднимает jsdom (инвариант
 * 5 карты `docs/map/ui.md`). Три шва, каждый ломается молча:
 *   1. вкладка ведёт на адрес, которого нет в роутере → 404;
 *   2. ⌔K-палитра не знает раздел, который есть во вкладках → не ищется;
 *   3. разметка зовёт ключ, которого нет в словаре → `undefined` на экране.
 */

const REPO = resolve(import.meta.dirname, '../../../..');

function code(source: string): string {
  return source
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
}
function read(rel: string): string {
  return code(readFileSync(resolve(REPO, rel), 'utf8'));
}

const layout = read('ui/src/components/settings-layout.tsx');
const router = read('ui/src/router.tsx');
const palette = read('ui/src/components/command-palette.tsx');

/** Пути вкладок из `SETTINGS_TABS`: `path: ''` и `path: '/security'` … */
function tabPaths(): string[] {
  const block = layout.slice(layout.indexOf('SETTINGS_TABS'), layout.indexOf('] as const'));
  return [...block.matchAll(/path: '([^']*)'/g)].map((m) => m[1] as string);
}

describe('вкладки настроек', () => {
  it('вкладок четыре, и первая — индексная', () => {
    expect(tabPaths()).toEqual(['', '/security', '/backups', '/about']);
  });

  it('каждая вкладка — зарегистрированный маршрут-ребёнок /settings', () => {
    // Дети объявлены относительными путями внутри блока `settings`. Якорь не
    // `path: 'settings'` — эта строка первым делом находится в СОВСЕМ другом
    // месте (вкладка `settings` проекта, `path: 'projects/:id'`), а не
    // `// Старые пути` — `code()` вычищает комментарии из всего файла ДО
    // поиска, так что этот маркер никогда не находится (indexOf вернул бы -1,
    // и slice тихо съел бы весь хвост роутера). `<SettingsLayout />` и
    // `<Navigate to="/settings/backups"` — единственные вхождения в файле.
    const start = router.indexOf('element: <SettingsLayout />');
    const end = router.indexOf('<Navigate to="/settings/backups"');
    expect(start, 'начало блока settings не найдено').toBeGreaterThan(0);
    expect(end, 'конец блока settings не найден').toBeGreaterThan(0);
    const settingsBlock = router.slice(start, end);
    expect(settingsBlock).toContain('<SettingsLayout />');
    expect(settingsBlock).toContain('index: true');
    for (const p of tabPaths().filter(Boolean)) {
      expect(settingsBlock, p).toContain(`path: '${p.slice(1)}'`);
    }
  });

  it('⌘K-палитра называет каждую вкладку', () => {
    for (const p of tabPaths()) {
      expect(palette, p).toContain(`to: '/settings${p}'`);
    }
  });

  it('палитра гейтит платформенную безопасность тем же правом, что и вкладка', () => {
    const entry = palette.slice(
      palette.indexOf("to: '/settings/security'"),
      palette.indexOf('},', palette.indexOf("to: '/settings/security'")),
    );
    expect(entry).toContain("permission: 'manage_settings'");
  });

  it('индексная вкладка помечена end, иначе подсветится на всех соседях', () => {
    expect(layout).toMatch(/end=\{tab\.path === ''\}/);
  });

  it('вкладка «Безопасность» стоит за правом, остальные — нет', () => {
    const block = layout.slice(layout.indexOf('SETTINGS_TABS'), layout.indexOf('] as const'));
    expect(block).toContain("permission: 'manage_settings'");
    expect((block.match(/permission:/g) ?? []).length).toBe(1);
  });

  it('личный раздел доступен всем, управление аккаунтами только владельцу', () => {
    const account = read('ui/src/pages/account.tsx');
    expect(router).toContain("path: 'account'");
    expect(palette).toContain("to: '/account'");
    expect(account).toContain("can(user, 'manage_users') && <SettingsUsersPage />");
    expect(account).toContain('<PasswordSection />');
    expect(account).toContain('<TotpSection />');
    expect(account).toContain('<SessionsSection />');
    expect(router).toContain('<Navigate to="/account" replace />');
  });

  it('IP и mTLS собраны на платформенной безопасности, а обновления — у версии', () => {
    const security = read('ui/src/pages/security.tsx');
    const platform = read('ui/src/pages/platform-settings.tsx');
    const about = read('ui/src/pages/about.tsx');
    expect(security).toContain('<IpWhitelistSection />');
    expect(security).toContain('<MtlsSection />');
    expect(security).toContain("can(user, 'manage_settings')");
    expect(platform).not.toContain('<IpWhitelistSection />');
    expect(platform).not.toContain('<UpdateSection />');
    expect(about).toContain("can(user, 'manage_settings') && <UpdateSection />");
  });

  it('все ключи словаря, которые зовёт оболочка, существуют', () => {
    const keys = [...layout.matchAll(/\bt\(\s*'([A-Za-z0-9_]+)'\s*\)/g)].map((m) => m[1]!);
    expect(keys.length).toBeGreaterThan(5);
    expect(keys.filter((k) => !(k in ru))).toEqual([]);
  });
});

describe('/settings/github — редирект, а не пропажа', () => {
  it('маршрут остался и сохраняет query (сервер зашивает возвраты сюда)', () => {
    const settingsBlock = router.slice(
      router.indexOf('element: <SettingsLayout />'),
      router.indexOf('<Navigate to="/settings/backups"'),
    );
    expect(settingsBlock).toMatch(
      /path: 'github',\s*element: <RedirectWithSearch to="\/settings" \/>/,
    );
  });
  it('карточка GitHub читает колбэк-параметры на /settings', () => {
    const section = read('ui/src/components/settings-github-section.tsx');
    expect(section).toContain('githubAppCallbackNotice(searchParams)');
    expect(section).toContain('submitManifestForm(');
  });
  it('страницы GitHub App больше нет — иначе две правды', () => {
    expect(existsSync(resolve(REPO, 'ui/src/pages/settings-github.tsx'))).toBe(false);
  });
});
