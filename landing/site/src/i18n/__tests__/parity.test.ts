/**
 * Паритет локалей.
 *
 * ЗАЧЕМ. Русская половина сайта живёт в коллекциях контента, английская — в
 * коде. Разъезжаются они молча и с обеих сторон: добавили пункт в
 * `features.json` — на английской версии его просто нет; переименовали `id` —
 * иконка в английской версии не находится; поменяли порядок — широкие ячейки
 * решётки и колонки таблицы сравнения уезжают не туда. Сборка при этом
 * зелёная, и заметить это можно только открыв вторую версию глазами.
 *
 * ЧТО ПРОВЕРЯЕМ: состав и ПОРЯДОК элементов каждой коллекции, набор ключей
 * словаря интерфейса и вложенных объектов текстов секций. Сами переводы не
 * проверяем — это работа человека, а не теста; но пустая строка там, где в
 * русском есть текст, всё-таки ловится.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { LOCALES } from '../index';
import { UI } from '../ui';
import { EN } from '../content.en';
import { DOCS, DOC_PAGES } from '../docs';
import { SEO, SEO_EN } from '../../config/seo';

import heroRu from '../../content/home/hero.json';
import sectionsRu from '../../content/home/sections.json';
import navigationRu from '../../content/nav/navigation.json';
import footerRu from '../../content/nav/footer.json';
import highlightsRu from '../../content/home/highlights.json';
import featuresRu from '../../content/home/features.json';
import statsRu from '../../content/home/stats.json';
import faqRu from '../../content/home/faq.json';
import compareRu from '../../content/home/compare.json';
import limitsRu from '../../content/home/limits.json';
import installRu from '../../content/home/install.json';
import securityRu from '../../content/home/security.json';
import partnersRu from '../../content/home/partners.json';

/** Коллекции-списки: русский файл ↔ английский массив. */
const LISTS: [string, { id: string }[], { id: string }[]][] = [
  ['highlights', highlightsRu, EN.highlights],
  ['features', featuresRu, EN.features],
  ['stats', statsRu, EN.stats],
  ['faq', faqRu, EN.faq],
  ['compare', compareRu, EN.compare],
  ['limits', limitsRu, EN.limits],
  ['install', installRu, EN.install],
  ['security', securityRu, EN.security],
  ['partners', partnersRu, EN.partners],
];

/** Одиночные записи: русский объект под ключом `main` ↔ английский объект. */
const SINGLETONS: [string, Record<string, unknown>, Record<string, unknown>][] = [
  ['hero', heroRu.main, EN.hero],
  ['sections', sectionsRu.main, EN.sections],
  ['navigation', navigationRu.main, EN.navigation],
  ['footer', footerRu.main, EN.footer],
];

/** Ключи объекта рекурсивно, в виде путей: `columns.legal.links.privacy`. */
function keyPaths(value: unknown, prefix = ''): string[] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return [prefix];
  return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) =>
    keyPaths(child, prefix ? `${prefix}.${key}` : key),
  );
}

describe('словарь интерфейса', () => {
  it('во всех локалях один и тот же набор ключей', () => {
    const reference = Object.keys(UI.ru).sort();
    for (const locale of LOCALES) {
      expect(Object.keys(UI[locale]).sort(), `локаль ${locale}`).toEqual(reference);
    }
  });

  it('одинаковое число этапов деплоя и колонок сравнения', () => {
    for (const locale of LOCALES) {
      expect(UI[locale].deploySteps).toHaveLength(UI.ru.deploySteps.length);
      expect(UI[locale].compareHeaders).toHaveLength(4);
      expect(UI[locale].stack).toHaveLength(UI.ru.stack.length);
    }
  });

  it('ни одна подпись не пустая', () => {
    for (const locale of LOCALES) {
      for (const [key, value] of Object.entries(UI[locale])) {
        if (typeof value === 'string') {
          expect(value.trim(), `${locale}.${key} пустая`).not.toBe('');
        }
      }
    }
  });
});

describe('контент: русские коллекции ↔ английский словарь', () => {
  it.each(LISTS)('%s — те же id в том же порядке', (_name, ru, en) => {
    expect(en.map((item) => item.id)).toEqual(ru.map((item) => item.id));
  });

  it.each(SINGLETONS)('%s — тот же набор полей', (_name, ru, en) => {
    expect(keyPaths(en).sort()).toEqual(keyPaths(ru).sort());
  });

  it('пустое поле остаётся пустым в обеих локалях, непустое — непустым', () => {
    // `badge`, `eyebrow`, `partners.title` в прототипе пусты намеренно: надписей
    // над заголовками в дизайне нет. Если такое поле заполнят по-английски и
    // забудут по-русски (или наоборот), версии начнут выглядеть по-разному.
    for (const [name, ru, en] of SINGLETONS) {
      for (const path of keyPaths(ru)) {
        const at = (obj: unknown, p: string) =>
          p.split('.').reduce<unknown>((acc, k) => (acc as Record<string, unknown>)?.[k], obj);
        const ruValue = at(ru, path);
        const enValue = at(en, path);
        if (typeof ruValue !== 'string') continue;
        expect(enValue === '', `${name}.${path}: пустота не совпадает`).toBe(ruValue === '');
      }
    }
  });
});

/** Маршруты локали: `src/pages/en/**` → ключи, под которыми лежит их мета. */
function routeKeysOf(dir: string): string[] {
  const root = resolve(process.cwd(), dir);
  if (!existsSync(root)) return [];
  const keys: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory() && existsSync(resolve(root, entry.name, 'index.astro'))) {
      keys.push(entry.name);
    }
    if (entry.isFile() && entry.name === 'index.astro') keys.push('home');
  }
  return keys;
}

describe('раздел документации', () => {
  it('во всех локалях один и тот же набор страниц справочника', () => {
    for (const locale of LOCALES) {
      for (const group of DOCS[locale].groups) {
        expect(
          group.items.map((item) => item.file),
          `${locale}/${group.id}: список страниц разошёлся`,
        ).toEqual([...DOC_PAGES[group.id]]);
      }
    }
  });

  it('цепочка и продукты одинаковой длины во всех локалях', () => {
    for (const locale of LOCALES) {
      expect(DOCS[locale].chain).toHaveLength(DOCS.ru.chain.length);
      expect(DOCS[locale].products.map((p) => p.id)).toEqual(DOCS.ru.products.map((p) => p.id));
    }
  });

  it('ни одно описание не пустое — пустая ячейка в таблице ссылок бесполезна', () => {
    for (const locale of LOCALES) {
      for (const group of DOCS[locale].groups) {
        for (const item of group.items) {
          expect(item.text.trim(), `${locale}/${group.id}/${item.file}`).not.toBe('');
        }
      }
    }
  });
});

describe('мета страниц', () => {
  it('у каждой английской страницы есть русская пара', () => {
    for (const key of Object.keys(SEO_EN)) {
      expect(SEO[key], `в SEO нет ключа ${key}`).toBeDefined();
    }
  });

  it('у каждой английской СТРАНИЦЫ есть своя мета', () => {
    // Пропущенный ключ ловится только сборкой (`seo.docs` undefined → падение
    // рендера), и то лишь когда страницу кто-то добавит. Здесь — раньше.
    const missing = routeKeysOf('src/pages/en').filter((key) => !SEO_EN[key]);
    expect(missing, `нет записи в SEO_EN: ${missing.join(', ')}`).toEqual([]);
  });

  it('английская мета заполнена, а не скопирована с русской', () => {
    for (const [key, page] of Object.entries(SEO_EN)) {
      expect(page.title.trim().length, `${key}: пустой title`).toBeGreaterThan(10);
      expect(page.description.trim().length, `${key}: пустой description`).toBeGreaterThan(50);
      expect(page.title, `${key}: title не переведён`).not.toBe(SEO[key].title);
    }
  });
});
