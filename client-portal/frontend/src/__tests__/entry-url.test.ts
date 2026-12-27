import { describe, it, expect } from 'vitest';
import { buildEntryUrl, isCategoryId, isForkCategory, matchEntryPath } from '../lib/entry-url';

/**
 * Каталог-UX A1 (спека D2/D6): URL-логика записей. buildEntryUrl и
 * isForkCategory перенесены из CatalogPage.tsx (поведение 1:1);
 * matchEntryPath — новый матчер для моста из iframe: path страницы →
 * {collection, slug}. Матчер НЕ отличает страницу товара от страницы
 * категории с валидным slug-именем — это ответственность вызывающего
 * (проверить slug по списку записей / fork-категории, спека D6).
 */

const CATS = [
  { id: 'mebel', name: 'Мебель' },
  { id: 'divany', name: 'Диваны', parent: 'mebel' },
  { id: 'svet', name: 'Свет' },
];

describe('buildEntryUrl', () => {
  it('категория с родителем — parent/id в пути', () => {
    expect(buildEntryUrl('https://site.ru', '/katalog/', CATS, 'divany', 'divan-rio')).toBe(
      'https://site.ru/katalog/mebel/divany/divan-rio/',
    );
  });

  it('корневая категория — только id', () => {
    expect(buildEntryUrl('https://site.ru', '/katalog/', CATS, 'svet', 'lampa')).toBe(
      'https://site.ru/katalog/svet/lampa/',
    );
  });

  it('нерезолвящаяся/пустая категория — сегмент категории пропускается, без двойного слэша', () => {
    expect(buildEntryUrl('https://site.ru', '/katalog/', CATS, 'ghost', 'x')).toBe(
      'https://site.ru/katalog/x/',
    );
    expect(buildEntryUrl('https://site.ru', '/katalog/', CATS, '', 'x')).toBe(
      'https://site.ru/katalog/x/',
    );
    expect(buildEntryUrl('https://site.ru', '/katalog/', undefined, 'divany', 'x')).toBe(
      'https://site.ru/katalog/x/',
    );
  });
});

describe('isForkCategory', () => {
  it('категория с детьми — fork; лист и мусор — нет', () => {
    expect(isForkCategory(CATS, 'mebel')).toBe(true);
    expect(isForkCategory(CATS, 'divany')).toBe(false);
    expect(isForkCategory(CATS, 'svet')).toBe(false);
    expect(isForkCategory(CATS, '')).toBe(false);
    expect(isForkCategory(undefined, 'mebel')).toBe(false);
    expect(isForkCategory(CATS, 42)).toBe(false);
  });
});

describe('matchEntryPath', () => {
  const ENTRIES = { products: { routeBase: '/katalog/' } };

  it('матч: path под routeBase, последний сегмент — валидный slug', () => {
    expect(matchEntryPath('/katalog/mebel/divany/divan-rio/', ENTRIES)).toEqual({
      collection: 'products',
      slug: 'divan-rio',
    });
    expect(matchEntryPath('/katalog/divan-rio/', ENTRIES)).toEqual({
      collection: 'products',
      slug: 'divan-rio',
    });
  });

  it('без хвостового слэша — тоже матч', () => {
    expect(matchEntryPath('/katalog/divan-rio', ENTRIES)).toEqual({
      collection: 'products',
      slug: 'divan-rio',
    });
  });

  it('query- и hash-хвосты отбрасываются', () => {
    expect(matchEntryPath('/katalog/divan-rio/?utm=1', ENTRIES)).toEqual({
      collection: 'products',
      slug: 'divan-rio',
    });
    expect(matchEntryPath('/katalog/divan-rio/#gallery', ENTRIES)).toEqual({
      collection: 'products',
      slug: 'divan-rio',
    });
    expect(matchEntryPath('/katalog/divan-rio?a=1#b', ENTRIES)).toEqual({
      collection: 'products',
      slug: 'divan-rio',
    });
  });

  it('точное равенство routeBase — не матч (корень каталога)', () => {
    expect(matchEntryPath('/katalog/', ENTRIES)).toBeNull();
    expect(matchEntryPath('/katalog', ENTRIES)).toBeNull();
  });

  it('чужой routeBase и префикс-ловушка — не матч', () => {
    expect(matchEntryPath('/o-nas/', ENTRIES)).toBeNull();
    expect(matchEntryPath('/', ENTRIES)).toBeNull();
    expect(matchEntryPath('/katalognaya/x/', ENTRIES)).toBeNull(); // /katalog — не префикс сегмента
  });

  it('невалидный последний сегмент — не матч', () => {
    expect(matchEntryPath('/katalog/Divan-Rio/', ENTRIES)).toBeNull();
    expect(matchEntryPath('/katalog/div_an/', ENTRIES)).toBeNull();
    expect(matchEntryPath(`/katalog/${'a'.repeat(65)}/`, ENTRIES)).toBeNull();
  });

  it('несколько коллекций — выигрывает самый длинный routeBase', () => {
    const entries = {
      products: { routeBase: '/k/' },
      special: { routeBase: '/k/special/' },
    };
    expect(matchEntryPath('/k/special/item-1/', entries)).toEqual({
      collection: 'special',
      slug: 'item-1',
    });
    expect(matchEntryPath('/k/item-2/', entries)).toEqual({
      collection: 'products',
      slug: 'item-2',
    });
  });

  it('routeBase "/" (корень сайта) не матчится — слишком неоднозначно', () => {
    expect(matchEntryPath('/anything/', { all: { routeBase: '/' } })).toBeNull();
  });

  it('пустая карта коллекций — null', () => {
    expect(matchEntryPath('/katalog/divan-rio/', {})).toBeNull();
  });
});

/**
 * CMS-F25 (живой прогон 2026-08-31, §10.5): мост из iframe принимал страницу
 * категории за товар. На `/katalog/bed/` появлялась кнопка «Редактировать
 * этот товар» и вела на `#/catalog/products/bed` — записи с таким слагом нет,
 * клиент упирался в «Запись не найдена». `matchEntryPath` так и задумана
 * (у неё нет данных категорий), сверку обязан делать вызывающий — теперь
 * делает, через `isCategoryId`.
 */
describe('isCategoryId — мост не путает категорию с товаром (CMS-F25)', () => {
  const CATS = [
    { id: 'sofa', name: 'Диваны' },
    { id: 'bed', name: 'Кровати' },
  ];

  it('идентификатор категории опознаётся', () => {
    expect(isCategoryId(CATS, 'bed')).toBe(true);
    expect(isCategoryId(CATS, 'sofa')).toBe(true);
  });

  it('слаг товара категорией не считается', () => {
    expect(isCategoryId(CATS, 'divan-rio')).toBe(false);
  });

  it('пустое и не-строки — не категория, а не падение', () => {
    expect(isCategoryId(CATS, '')).toBe(false);
    expect(isCategoryId(CATS, undefined)).toBe(false);
    expect(isCategoryId(CATS, 42)).toBe(false);
    expect(isCategoryId(undefined, 'bed')).toBe(false);
    expect(isCategoryId('не массив', 'bed')).toBe(false);
  });

  it('связка с матчером: путь категории даёт матч, который сверка обязана снять', () => {
    const entries = { products: { routeBase: '/katalog' } };
    const match = matchEntryPath('/katalog/bed/', entries);
    // Матчер сам по себе не отличает — это его заявленное поведение.
    expect(match).toEqual({ collection: 'products', slug: 'bed' });
    // А сверка отличает: именно она гасит кнопку.
    expect(isCategoryId(CATS, match!.slug)).toBe(true);
    // Для настоящего товара она кнопку не гасит.
    const real = matchEntryPath('/katalog/divan-rio/', entries);
    expect(isCategoryId(CATS, real!.slug)).toBe(false);
  });
});

/**
 * Task 7: плоская коллекция (без категорий) — правило одного сегмента.
 * `matchEntryPath` больше не матчит пагинацию плоской коллекции, поскольку
 * настоящая запись живёт ровно на одном сегменте под routeBase — /blog/<slug>/.
 * /blog/page/2/ — служебный маршрут сайта (реинкарнация CMS-F25 для плоских коллекций).
 */
describe('matchEntryPath — плоская коллекция, правило одного сегмента', () => {
  const blogContract = {
    routeBase: '/blog',
    itemSchema: { properties: { date: { type: 'string', format: 'date' } } },
  } as any;
  const productsContract = {
    routeBase: '/katalog',
    itemSchema: { properties: { category: { type: 'string', format: 'ref:categories' } } },
  } as any;

  it('плоская коллекция: /blog/page/2/ — пагинация, не запись (реинкарнация CMS-F25)', () => {
    expect(matchEntryPath('/blog/page/2/', { blog: blogContract })).toBeNull();
  });

  it('плоская коллекция: /blog/moya-statya/ — запись', () => {
    expect(matchEntryPath('/blog/moya-statya/', { blog: blogContract })).toEqual({
      collection: 'blog',
      slug: 'moya-statya',
    });
  });

  it('коллекция с категориями: путь в 2 сегмента матчится как раньше', () => {
    expect(matchEntryPath('/katalog/bed/sofa-1/', { products: productsContract })).toEqual({
      collection: 'products',
      slug: 'sofa-1',
    });
  });

  it('без itemSchema — старое поведение (совместимость)', () => {
    expect(matchEntryPath('/blog/page/2/', { blog: { routeBase: '/blog' } })).toEqual({
      collection: 'blog',
      slug: '2',
    });
  });
});
