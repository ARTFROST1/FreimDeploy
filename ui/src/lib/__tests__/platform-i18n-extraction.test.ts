import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { platform } from '@/i18n/platform';

/**
 * Замок зоны «платформа» волны 5: подписи восьми экранов живут в словаре, а
 * имена с диска клиента — в разметке.
 *
 * Почему это отдельный тест, а не строчка в `i18n.test.ts`. Хаб проверяет
 * СЛОВАРЬ (ключи не сталкиваются, английских фраз нет, путей нет). Никто,
 * кроме этого файла, не проверяет ОБРАТНОЕ направление: что подпись не осталась
 * зашитой в JSX. Пока такой проверки нет, извлечение «почти полное» — обычное
 * состояние: половина строк уехала, половина тихо живёт в разметке, и следующая
 * сессия думает, что зона сделана.
 *
 * Приём тот же, что у соседей (`page-destructive-usage.test.ts`,
 * `confirm-wiring.test.ts`): jsdom в проекте `ui` не поднимается (инвариант 5
 * карты docs/map/ui.md), поэтому `.tsx` читается ТЕКСТОМ.
 *
 * Границу «подпись / имя» тест держит с обеих сторон:
 *  - кириллицы вне комментариев в `.tsx` не остаётся (кроме поимённого списка
 *    ниже — это ТЕЛА КОМАНД, которые набирают на чужом сервере);
 *  - команды и пути, наоборот, ОБЯЗАНЫ остаться в разметке и не появиться в
 *    словаре — иначе их однажды переведут вместе с фразой, и инструкция станет
 *    нерабочей.
 */

const PAGES_DIR = resolve(import.meta.dirname, '../../pages');

/**
 * Десять экранов зоны «платформа». Восьмой из прежней семёрки
 * (`settings-github.tsx`) слился в `components/settings-github-section.tsx`
 * задачей 2.4 (ИА панели, 2026-09-06); задача 3.5 той же спеки добавила три
 * страницы `/servers/:id` (`server-overview.tsx`, `server-domains.tsx`,
 * `server-settings.tsx`) — счёт ниже (`toHaveLength`) обновлён вместе с
 * массивом.
 */
const PAGES = [
  'dashboard.tsx',
  'servers.tsx',
  'server-overview.tsx',
  'server-domains.tsx',
  'server-settings.tsx',
  'platform-settings.tsx',
  'settings-users.tsx',
  'security.tsx',
  'backups.tsx',
  'cms.tsx',
] as const;

/**
 * Кириллица, которой законно остаться в разметке.
 *
 * Все четыре — ВНУТРИ команды или адреса, то есть внутри того, что человек
 * копирует и выполняет, а не читает. Перевести «сервер» в `root@сервер` можно,
 * а вот вынести строку целиком в словарь нельзя: там она стоит рядом с
 * `/etc/frostdeploy/...` и `fd-mtls`, и первый же переводчик заменит имя на
 * диске (рамка `AGENTS.md`).
 */
const ALLOWED_CYRILLIC = [
  // security.tsx — путь назад из-под включённого mTLS-гейта.
  'ssh -L 9000:127.0.0.1:9000 root@сервер',
  // security.tsx — забрать `.p12` с сервера панели.
  'scp root@сервер:/etc/frostdeploy/mtls/clients/macbook.p12 ~/Downloads/',
  // backups.tsx — готовая проверка для внешнего watchdog.
  'curl -fsS -H "X-Backup-Health-Token: ${issuedToken}" https://<панель>/api/backups/health',
  // cms.tsx — шаблон адреса портала, а не фраза.
  'cms.&lt;домен&gt;',
] as const;

const COMPONENTS_DIR = resolve(import.meta.dirname, '../../components');
/**
 * Секции, вынесенные из platform-settings.tsx волной ИА 2026-09-06, плюс два
 * новых компонента той же волны, добавленных финальным ревью 2026-09-06:
 * `backup-provision-dialog.tsx` и `server-helpers.tsx` — оба ходят за
 * подписями в словарь (`from '@/i18n'`), как и семь секций выше.
 *
 * НЕ добавлены `settings-card-skeleton.tsx` и `redirect-with-search.tsx` —
 * тоже родились в эту волну, но у обоих нет ни одной строки текста для
 * владельца (первый — только `<Skeleton>`-полоски без подписей, второй —
 * голый `<Navigate>` без разметки): импортировать `@/i18n` им не за чем, и
 * добавление сюда просто завалило бы «каждая секция ходит за подписями в
 * словарь» без единой реальной строки для извлечения.
 */
const COMPONENTS = [
  'settings-server-section.tsx',
  'settings-domain-section.tsx',
  'settings-admin-domain-section.tsx',
  'settings-notify-section.tsx',
  'settings-ip-whitelist-section.tsx',
  'settings-password-section.tsx',
  'settings-github-section.tsx',
  'backup-provision-dialog.tsx',
  'server-helpers.tsx',
  // Карточка «Обновления» (волна самообновления, 2026-09-07) — восьмая секция
  // «Платформы». Команда `sudo frostdeploy update` в ней не встречается вовсе:
  // она литерал в `lib/self-update.ts` и уезжает в словарь аргументом.
  'settings-update-section.tsx',
] as const;

/** Комментарии не в счёт: они объясняют, ПОЧЕМУ строки в файле больше нет. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function body(name: string): string {
  return stripComments(readFileSync(join(PAGES_DIR, name), 'utf8'));
}

function componentBody(name: string): string {
  return stripComments(readFileSync(join(COMPONENTS_DIR, name), 'utf8'));
}

describe('волна 5: подписи зоны «платформа» живут в словаре', () => {
  it('зона не пуста — иначе тест зелен впустую', () => {
    expect(PAGES).toHaveLength(10);
    for (const name of PAGES) expect(body(name).length).toBeGreaterThan(1000);
  });

  it('каждая страница зоны ходит за подписями в словарь', () => {
    for (const name of PAGES) {
      expect(body(name), name).toMatch(/from '@\/i18n'/);
    }
  });

  it('русского текста вне словаря в разметке не осталось', () => {
    const offenders: string[] = [];
    for (const name of PAGES) {
      for (const line of body(name).split('\n')) {
        if (!/[А-Яа-яЁё]/.test(line)) continue;
        if (ALLOWED_CYRILLIC.some((allowed) => line.includes(allowed))) continue;
        offenders.push(`${name}: ${line.trim()}`);
      }
    }
    expect(offenders, 'подпись обязана уехать в ui/src/i18n/platform.ts').toEqual([]);
  });

  it('список исключений не протух — каждое всё ещё встречается', () => {
    // Иначе он превращается в разрешение, выданное неизвестно чему.
    const all = PAGES.map(body).join('\n');
    for (const allowed of ALLOWED_CYRILLIC) {
      expect(all, allowed).toContain(allowed);
    }
  });
});

/**
 * Задачи 2.1–2.3 (ИА панели, 2026-09-06) вынесли шесть секций из
 * `platform-settings.tsx` в `components/`. Замок выше резолвится строго
 * против `PAGES_DIR` — секция в `components/` из-под него молча выпадает.
 * Проверка та же, что и по `PAGES`, только по своему списку и каталогу.
 */
describe('волна 5 + ИА панели: секции платформы тоже без голой кириллицы', () => {
  it('список компонентов не пуст — иначе тест зелен впустую', () => {
    expect(COMPONENTS).toHaveLength(10);
    for (const name of COMPONENTS) expect(componentBody(name).length).toBeGreaterThan(500);
  });

  it('каждая секция ходит за подписями в словарь', () => {
    for (const name of COMPONENTS) {
      expect(componentBody(name), name).toMatch(/from '@\/i18n'/);
    }
  });

  it('русского текста вне словаря в разметке секций не осталось', () => {
    const offenders: string[] = [];
    for (const name of COMPONENTS) {
      for (const line of componentBody(name).split('\n')) {
        if (!/[А-Яа-яЁё]/.test(line)) continue;
        if (ALLOWED_CYRILLIC.some((allowed) => line.includes(allowed))) continue;
        offenders.push(`${name}: ${line.trim()}`);
      }
    }
    expect(offenders, 'подпись обязана уехать в ui/src/i18n/platform.ts').toEqual([]);
  });
});

describe('волна 5: имена с диска клиента остались в разметке', () => {
  /**
   * Позитивная половина правила. Без неё «зелено» достигается переносом
   * команды в словарь — то есть ровно тем, что запрещено.
   */
  const MUST_STAY: Record<string, string[]> = {
    'security.tsx': [
      'sudo fd-mtls init',
      'sudo fd-mtls issue macbook',
      'sudo fd-mtls revoke iphone',
      'sudo fd-mtls revoke phone',
      'sudo frostdeploy reset-password',
      '/etc/frostdeploy/mtls/clients/macbook.p12',
    ],
    'backups.tsx': [
      // Путь к `.env` и утилита распечатывания передаются в словарные функции
      // АРГУМЕНТОМ — значит, литерал обязан лежать здесь.
      "'/opt/frostdeploy/.env'",
      "'fd-unseal --gen-key'",
      "'restic forget --prune'",
      'node tools/fd-unseal.js --gen-key',
      // §3.45: имя бакета — свободный текст владельца, и подсказка звучит
      // текущим именем продукта. Известный остаток переименования, не контракт.
      'freimdeploy-backups',
    ],
  };

  for (const [page, needles] of Object.entries(MUST_STAY)) {
    it(`${page} держит свои команды и пути литералами`, () => {
      const src = body(page);
      for (const needle of needles) expect(src, needle).toContain(needle);
    });
  }

  it('settings-github-section.tsx держит имя контракта литералом', () => {
    // Задача 2.4 (ИА панели): GitHub App переехал из `pages/settings-github.tsx`
    // в `components/settings-github-section.tsx` — `'frostdeploy.json'`
    // по-прежнему передаётся аргументом, а не лежит в словаре (шапка файла).
    expect(componentBody('settings-github-section.tsx')).toContain("'frostdeploy.json'");
  });

  it('settings-admin-domain-section.tsx держит запасной плейсхолдер литералом', () => {
    // Задача 2.2 (ИА панели): `AdminDomainSection` переехала из
    // `pages/platform-settings.tsx` в свой файл компонента — плейсхолдер
    // остался ровно тем же, дословно, просто в другом файле.
    const src = stripComments(
      readFileSync(resolve(PAGES_DIR, '../components/settings-admin-domain-section.tsx'), 'utf8'),
    );
    expect(src).toContain('frostdeploy.example.com');
  });

  it('этих имён нет в словаре зоны', () => {
    // `i18n.test.ts` ловит только `/opt|/var/lib|/etc/frostdeploy` и `FD_*`.
    // Здесь список шире — ровно тем, что встречается в этой зоне.
    const FROZEN = [
      /frostdeploy\.json/,
      /sudo frostdeploy/,
      /\bfd-mtls\b/,
      /\bfd-unseal\b/,
      /restic forget/,
      /freimdeploy-backups/,
    ];
    const offenders = Object.entries(platform)
      .filter(([, v]) => typeof v === 'string')
      .filter(([, v]) => FROZEN.some((re) => re.test(v as string)))
      .map(([k]) => k);
    expect(offenders, 'передай имя аргументом функции словаря из разметки').toEqual([]);
  });
});

describe('волна 5: ключи зоны не столкнутся с соседними модулями', () => {
  it('каждый ключ начинается с имени зоны', () => {
    // Склейка в `index.ts` ПЛОСКАЯ: тёзка из соседнего модуля молча перекрыл бы
    // строку. Арифметику сумм считает хаб, а имя зоны — здесь, где видно, чьё.
    const offenders = Object.keys(platform).filter((k) => !k.startsWith('platform'));
    expect(offenders).toEqual([]);
  });

  it('в зоне есть и строки, и функции подстановки', () => {
    const values = Object.values(platform);
    expect(values.filter((v) => typeof v === 'string').length).toBeGreaterThan(300);
    expect(values.filter((v) => typeof v === 'function').length).toBeGreaterThan(40);
  });
});
