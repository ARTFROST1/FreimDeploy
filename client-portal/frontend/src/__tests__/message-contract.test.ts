import { describe, it, expect } from 'vitest';

// Drift guard for the fd-edit <-> portal postMessage contract (same idea as
// astro-starter's UNIT_CONTENT snapshot tests): overlay-bridge.ts's header
// comment is the single source of truth for the protocol, documented in
// parallel in astro-starter's public/fd-edit.js. Neither file imports a
// shared constant for the message `type` strings — they're independently
// hand-kept in sync across two separate repos — so this only asserts that
// every type this test knows about still appears, quoted, somewhere in
// overlay-bridge.ts. It can't verify fd-edit.js (a different repo/build);
// it exists to catch someone renaming or dropping a type on the portal side
// without updating its own header doc / the OverlayMessage union.
//
// Update this list whenever the protocol changes (Task 12: added
// 'apply-miss' to fromIframe; toIframe already covered 'focus').
const MESSAGES = {
  // site (fd-edit.js) -> portal, OverlayMessage['type']
  fromIframe: ['ready', 'select', 'edit', 'url', 'pages', 'apply-miss'],
  // portal -> site (fd-edit.js), one per postX() helper below
  toIframe: ['init', 'apply', 'focus', 'mode'],
};

describe('message contract', () => {
  it('lists stay in sync with overlay-bridge handlers', async () => {
    const src = await import('node:fs').then((fs) =>
      fs.readFileSync(new URL('../overlay-bridge.ts', import.meta.url), 'utf8'),
    );
    for (const type of [...MESSAGES.fromIframe, ...MESSAGES.toIframe]) {
      expect(src).toContain(`'${type}'`);
    }
  });
});

// Мост из iframe (каталог-UX B, спека D6). НОВЫХ строк протокола фаза не
// добавила: путь страницы превью уже приходит в 'url' {href} (шлётся
// fd-edit.js на каждой загрузке — Astro-сайты MPA, навигация = новая
// загрузка/handshake). Здесь пинится портальная проводка поверх него:
//  - Editor сопоставляет href ТОЛЬКО через matchEntryPath из lib/entry-url
//    (та же грамматика slug/routeBase, что у hash-роутера) — локальная копия
//    матчера в .tsx означала бы дрейф, как в catalog-split.test.ts;
//  - переход к записи — через единый guard formatRoute({kind:
//    'catalog-entry'}), а не ручная сборка '#/catalog/…';
//  - Toolbar рендерит кнопку только при переданном onEditEntry (нет entries
//    или нет матча → null → кнопки нет).
// Сам href по-прежнему принимается только после проверки origin
// (e.origin === siteOrigin) и isSafeSitePath — см. 'url'-обработчик Editor.
describe('мост из iframe (каталог-UX B)', () => {
  const read = async (rel: string) =>
    (await import('node:fs')).readFileSync(new URL(rel, import.meta.url), 'utf8');

  it('Editor матчит путь iframe только через lib/entry-url и уходит через formatRoute', async () => {
    const src = await read('../Editor.tsx');
    expect(src).toMatch(
      /import\s*\{[^}]*\bmatchEntryPath\b[^}]*\}\s*from\s*['"]\.\/lib\/entry-url['"]/,
    );
    expect(src).toMatch(/matchEntryPath\(currentPath,\s*entryContracts\)/);
    expect(src).not.toMatch(/function matchEntryPath/);
    expect(src).toMatch(/formatRoute\(\{\s*kind:\s*'catalog-entry'/);
  });

  // CMS-F25 (живой прогон 2026-08-31): матч сам по себе кнопку ещё не
  // оправдывает. `matchEntryPath` сознательно не отличает страницу товара от
  // страницы категории со slug-подобным именем, и её комментарий вменяет
  // сверку вызывающему; сверки не делал никто, и на `/katalog/bed/` кнопка
  // вела на `#/catalog/products/bed` — в «Запись не найдена».
  it('Editor гасит кнопку, когда сегмент — идентификатор категории', async () => {
    const src = await read('../Editor.tsx');
    expect(src).toMatch(
      /import\s*\{[^}]*\bisCategoryId\b[^}]*\}\s*from\s*['"]\.\/lib\/entry-url['"]/,
    );
    expect(src).not.toMatch(/function isCategoryId/);
    // Сырой матч наружу уходить не должен — только просеянный сверкой.
    expect(src).toMatch(/isCategoryId\(categoriesRawValue,\s*rawEntryMatch\.slug\)\s*\?\s*null/);
    expect(src).toMatch(/onEditEntry\s*=\s*entryMatch/);
  });

  it('Toolbar показывает «Редактировать эту запись» только при onEditEntry', async () => {
    const src = await read('../Toolbar.tsx');
    expect(src).toMatch(/\{onEditEntry\s*&&/);
    expect(src).toContain("t('editThisEntry')");
  });
});

/**
 * CMS-F29 (живой прогон 2026-08-31, §8): в окне 1000px ссылка «Открыть сайт ↗»
 * уезжала за правый край (замер: координаты 1063–1173 при ширине 1000), а вся
 * страница получала горизонтальную прокрутку.
 *
 * Причина геометрическая: подписи в тулбаре прятались по ширине ОКНА
 * (`max-[900px]:hidden`), тогда как самому тулбару достаётся окно МИНУС
 * фиксированные 420px сайдбара. В полосе 900–1180px подписи ещё полные, а
 * места уже нет. Ниже 900px обратная беда: сайдбар складывается в колонку,
 * тулбар получает всю ширину — и подписи прятались зря.
 *
 * Поэтому порог переехал на контейнерный запрос: вопрос «сколько места у ЭТОЙ
 * полосы» вместо «какое окно». Тест сторожит именно это — чтобы порог не
 * вернули на ширину окна «потому что привычнее».
 */
describe('Toolbar — подписи меряются по тулбару, а не по окну (CMS-F29)', () => {
  const read = (rel: string) =>
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    (require('node:fs') as typeof import('node:fs')).readFileSync(
      new URL(rel, import.meta.url),
      'utf8',
    );
  const src = read('../Toolbar.tsx');

  it('корень тулбара объявлен контейнером', () => {
    const root = src.slice(src.indexOf('<div className="'), src.indexOf('<Tabs'));
    expect(root).toContain('@container');
  });

  it('подписи прячутся контейнерным порогом, а не оконным', () => {
    // Смотрим только на классы: в шапке файла оконный порог упомянут как
    // история находки, и запрещать его в комментарии незачем.
    const classNames = [...src.matchAll(/className="([^"]*)"/g)].map((m) => m[1]).join(' ');
    expect(classNames).toMatch(/@max-\[\d+px\]:hidden/);
    // Именно оконный порог и был багом — вернуться он не должен.
    expect(classNames).not.toMatch(/(^|\s)max-\[\d+px\]:/);
  });

  it('все четыре подписи спрятаны одним и тем же порогом', () => {
    const thresholds = [...src.matchAll(/@max-\[(\d+)px\]:hidden/g)].map((m) => m[1]);
    expect(thresholds).toHaveLength(4);
    expect(new Set(thresholds).size).toBe(1);
  });

  it('пикер страниц растягивается по тому же порогу', () => {
    expect(src).toMatch(/@max-\[\d+px\]:max-w-none @max-\[\d+px\]:flex-1/);
  });
});

// CMS-F31. Это СТОРОЖ ПО ИСХОДНИКУ, а не проверка поведения: порядок
// React-эффектов юнитом здесь не воспроизвести — фронт-тесты портала не
// импортируют .tsx (react на этапе тестов CI не установлен). Сторож ловит
// ровно один вид дрейфа: если раскрытие карточки уедет обратно «только в
// эффект», клик по товару или вопросу на живом сайте снова станет
// двухшаговым — карточка раскроется, а фокус не попадёт в поле, потому что
// эффект фокуса успел отработать по ещё скрытому содержимому <details>.
describe('Editor: клик с сайта раскрывает карточку в том же рендере (CMS-F31)', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const src = (require('node:fs') as typeof import('node:fs')).readFileSync(
    new URL('../Editor.tsx', import.meta.url),
    'utf8',
  );

  const selectHandler = (() => {
    const start = src.indexOf("if (msg.type === 'select' && msg.path)");
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf("if (msg.type === 'apply-miss'", start);
    expect(end).toBeGreaterThan(start);
    return src.slice(start, end);
  })();

  it('обработчик select сам раскрывает карточку, а не ждёт эффекта', () => {
    expect(selectHandler).toContain('setExpandedItems');
    expect(selectHandler).toContain('expandKey(path.collection, path.itemId)');
  });

  it('раскрывает только записи коллекций-списков — у singleton нет itemId', () => {
    expect(selectHandler).toMatch(/if \(path\.itemId\)/);
  });

  it('эффект по selected остаётся — у него свои источники', () => {
    // Мост из iframe в каталоге и восстановление маршрута ставят `selected`
    // мимо этого обработчика; убрать эффект — сломать их.
    expect(src).toMatch(/useEffect\(\(\) => \{\s*if \(!selected\?\.itemId\) return;/);
  });
});
