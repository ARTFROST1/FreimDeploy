import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Which fields MUST be visually editable (annotated with data-cms) for every
 * item of each collection. Extend this map when annotating new sections —
 * it is the single place that defines the click-to-edit surface.
 */
const VISUAL_FIELDS: Record<string, string[]> = {
  features: ['title', 'description'],
  faq: ['question', 'answer'],
  stats: ['value', 'label'],
  partners: ['name'],
};

/**
 * Optional fields of array collections: the element only renders when the
 * field is filled (empty `suffix` → no span, empty `logo` → text plaque
 * instead of an image), so the guard checks each item conditionally.
 * Image fields (`logo`) are annotated on the `<img>` itself
 * (`data-cms` + `data-fd-attr="src"`).
 */
const OPTIONAL_VISUAL_FIELDS: Record<string, string[]> = {
  stats: ['suffix'],
  partners: ['logo'],
};

/**
 * Singleton collections rendered on EVERY page (home included) — Header and
 * Footer are global layout chrome, `hero`/`sections` are home-only but the
 * home page is the one we read here. Annotated as `collection::field`
 * (empty itemId). Same rot-guard as VISUAL_FIELDS, one attribute per field.
 */
const SINGLETON_FIELDS: Record<string, string[]> = {
  /**
   * `badge` здесь намеренно НЕТ. Раскладка первого экрана на лендинге —
   * `plate`, и надписи над заголовком в ней не предусмотрено: в утверждённом
   * прототипе v9 её нет ни у одной секции. Поле осталось в схеме, потому что
   * его рендерят раскладки `centered`/`split`/`cover` — они смонтированы на
   * витрине `/ui-kit/` и остаются рабочими для других проектов на стартере.
   *
   * Требовать его аннотацию на главной значило бы требовать вставить в
   * разметку невидимый элемент ради зелёного теста — то есть подогнать сайт
   * под стража вместо того, чтобы страж описывал сайт.
   */
  hero: ['title', 'subtitle', 'ctaPrimary', 'ctaSecondary', 'caption'],
  sections: [
    'features.eyebrow',
    'features.title',
    'features.subtitle',
    'intro.eyebrow',
    'intro.title',
    'intro.body',
    'cta.title',
    'cta.subtitle',
    'faq.eyebrow',
    'faq.title',
    'stats.eyebrow',
    'stats.title',
    'partners.title',
  ],
  navigation: [
    'ctaLabel',
    'menu.panel',
    'menu.cms',
    'menu.deploy',
    'menu.install',
    'menu.compare',
  ],
  footer: [
    'columns.sections.title',
    'columns.sections.links.panel',
    'columns.sections.links.cms',
    'columns.sections.links.deploy',
    'columns.sections.links.compare',
    'columns.sections.links.demo',
    'columns.legal.title',
    'columns.legal.links.privacy',
    'columns.legal.links.terms',
    'copyrightSuffix',
  ],
};

/**
 * Поля, которые рендерятся не на главной, а на своей странице: правовые
 * документы печатают факты оператора из синглтона `legal`. Ключи — пути в
 * `dist/`.
 */
const ROUTE_SINGLETON_FIELDS: Record<string, Record<string, string[]>> = {
  // Правовые документы. В CMS вынесены ТОЛЬКО факты оператора (реквизиты,
  // ФИО, даты редакций) — проза остаётся в коде, см. доккоммент legalSchema.
  // `legal::rkn.*` здесь нет намеренно: строка про уведомление Роскомнадзора
  // рендерится, только когда клиент заполнил номер и дату, а пока они пусты —
  // её в разметке нет.
  'privacy-policy/index.html': {
    legal: [
      'operator.fullName',
      'operator.inn',
      'operator.ogrnip',
      'operator.registrationAddress',
      'responsible.fullName',
      'dates.privacy',
    ],
    },
  'terms/index.html': {
    legal: [
      'operator.fullName',
      'operator.inn',
      'operator.ogrnip',
      'operator.registrationAddress',
      'dates.terms',
    ],
    },
};

const ROOT = resolve(import.meta.dirname, '../..');
const DIST_INDEX = resolve(ROOT, 'dist/index.html');

/** Raw items of a `src/content/home/*.json` collection, typed by the caller —
 *  used where a field beyond `id` is needed (e.g. the conditional
 *  optional-field checks below). */
function itemsOf<T extends { id: string }>(collection: string): T[] {
  return JSON.parse(
    readFileSync(resolve(ROOT, `src/content/home/${collection}.json`), 'utf-8'),
  ) as T[];
}

function itemIds(collection: string): string[] {
  return itemsOf<{ id: string }>(collection).map((item) => item.id);
}

/** Every data-cms value must be exactly `collection:itemId:field` — 2 colons,
 *  itemId empty for singletons. Guards against typos like a stray ':' inside
 *  a dot-path field name. */
function assertNoMalformed(html: string, label: string) {
  const all = html.match(/data-cms="[^"]*"/g) ?? [];
  for (const attr of all) {
    const value = attr.slice('data-cms="'.length, -1);
    expect(value.split(':').length, `malformed ${attr} in ${label}`).toBe(3);
  }
}

describe('data-cms annotations (run `npm run build` first — reads dist/*.html)', () => {
  let homeHtml = '';

  beforeAll(() => {
    expect(
      existsSync(DIST_INDEX),
      'dist/index.html not found — run `npm run build` before `npm test`',
    ).toBe(true);
    homeHtml = readFileSync(DIST_INDEX, 'utf-8');
  });

  for (const [collection, fields] of Object.entries(VISUAL_FIELDS)) {
    it(`${collection}: every item has every visual field annotated (home page)`, () => {
      for (const id of itemIds(collection)) {
        for (const field of fields) {
          const attr = `data-cms="${collection}:${id}:${field}"`;
          expect(homeHtml.includes(attr), `missing ${attr} in dist/index.html`).toBe(true);
        }
      }
    });
  }

  for (const [collection, fields] of Object.entries(OPTIONAL_VISUAL_FIELDS)) {
    it(`${collection}: optional fields annotated when filled (home page)`, () => {
      for (const item of itemsOf<{ id: string } & Record<string, unknown>>(collection)) {
        for (const field of fields) {
          if (!item[field]) continue;
          const attr = `data-cms="${collection}:${item.id}:${field}"`;
          expect(homeHtml.includes(attr), `missing ${attr} in dist/index.html`).toBe(true);
        }
      }
    });
  }

  for (const [collection, fields] of Object.entries(SINGLETON_FIELDS)) {
    it(`${collection}: every singleton field annotated (home page)`, () => {
      for (const field of fields) {
        const attr = `data-cms="${collection}::${field}"`;
        expect(homeHtml.includes(attr), `missing ${attr} in dist/index.html`).toBe(true);
      }
    });
  }

  it('no malformed data-cms attributes on the home page', () => {
    assertNoMalformed(homeHtml, 'dist/index.html');
  });

  // ---- non-home pages: the `legal` singleton is route-specific ----------
  for (const [route, collections] of Object.entries(ROUTE_SINGLETON_FIELDS)) {
    const distPath = resolve(ROOT, 'dist', route);

    describe(`dist/${route}`, () => {
      let html = '';

      beforeAll(() => {
        expect(
          existsSync(distPath),
          `dist/${route} not found — run \`npm run build\` before \`npm test\``,
        ).toBe(true);
        html = readFileSync(distPath, 'utf-8');
      });

      for (const [collection, fields] of Object.entries(collections)) {
        it(`${collection}: every singleton field annotated`, () => {
          for (const field of fields) {
            const attr = `data-cms="${collection}::${field}"`;
            expect(html.includes(attr), `missing ${attr} in dist/${route}`).toBe(true);
          }
        });
      }

      it('no malformed data-cms attributes', () => {
        assertNoMalformed(html, `dist/${route}`);
      });
    });
  }

});
