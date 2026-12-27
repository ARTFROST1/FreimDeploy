import { describe, it, expect } from 'vitest';
import { decodeDataUriIcon, pickIconHref, pickProjectDomain } from '../favicon-service';

/**
 * Выбор иконки из HTML. Просто дёрнуть `/favicon.ico` мало: наш же
 * astro-стартер объявляет иконку как `<link rel="icon" href="/favicon.svg">`,
 * и слепой запрос .ico вернул бы 404 на собственных сайтах.
 */

const wrap = (head: string): string =>
  `<!doctype html><html><head>${head}</head><body></body></html>`;

describe('pickIconHref', () => {
  it('находит обычный rel="icon"', () => {
    expect(pickIconHref(wrap('<link rel="icon" href="/favicon.svg">'))).toBe('/favicon.svg');
  });

  it('понимает rel="shortcut icon" — старая, но живая форма', () => {
    expect(pickIconHref(wrap('<link rel="shortcut icon" href="/fav.ico">'))).toBe('/fav.ico');
  });

  it('не путает icon с произвольным rel, содержащим слово icon', () => {
    expect(pickIconHref(wrap('<link rel="preload" href="/icon-font.woff2">'))).toBeNull();
    expect(pickIconHref(wrap('<link rel="iconic" href="/nope.png">'))).toBeNull();
  });

  it('регистр rel и порядок атрибутов значения не имеют', () => {
    expect(pickIconHref(wrap('<link HREF="/a.png" REL="ICON">'))).toBe('/a.png');
  });

  it('принимает одинарные кавычки', () => {
    expect(pickIconHref(wrap("<link rel='icon' href='/b.png'>"))).toBe('/b.png');
  });

  it('предпочитает apple-touch-icon: он крупнее и годится для градиента', () => {
    const html = wrap(
      '<link rel="icon" href="/small.ico"><link rel="apple-touch-icon" href="/big.png">',
    );
    expect(pickIconHref(html)).toBe('/big.png');
  });

  it('при нескольких размерах берёт больший', () => {
    const html = wrap(
      '<link rel="icon" sizes="16x16" href="/16.png"><link rel="icon" sizes="180x180" href="/180.png">',
    );
    expect(pickIconHref(html)).toBe('/180.png');
  });

  it('svg считает крупным — он векторный и масштабируется без потерь', () => {
    const html = wrap(
      '<link rel="icon" sizes="32x32" href="/32.png"><link rel="icon" href="/i.svg">',
    );
    expect(pickIconHref(html)).toBe('/i.svg');
  });

  it('игнорирует пустой href', () => {
    expect(pickIconHref(wrap('<link rel="icon" href="">'))).toBeNull();
  });

  it('null, когда ссылок на иконку нет', () => {
    expect(pickIconHref(wrap('<title>нет иконки</title>'))).toBeNull();
    expect(pickIconHref('')).toBeNull();
  });

  it('не заглядывает в body — там может лежать чужая разметка', () => {
    const html = '<html><head></head><body><link rel="icon" href="/evil.png"></body></html>';
    expect(pickIconHref(html)).toBeNull();
  });
  it('отдаёт data-URI целиком — пробелы внутри href его не обрезают', () => {
    // В `viewBox='0 0 100 100'` есть пробелы, а в атрибуте — вложенные
    // одинарные кавычки. Разбор по «до первого пробела» вернул бы огрызок,
    // который потом не декодируется, и иконки бы не было — молча.
    const href =
      "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E" +
      "%3Ctext y='.9em'%3E%E2%98%95%3C/text%3E%3C/svg%3E";
    expect(pickIconHref(wrap(`<link rel="icon" href="${href}">`))).toBe(href);
  });
});

describe('pickProjectDomain', () => {
  it('берёт первый адрес — он основной, список приходит отсортированным', () => {
    expect(
      pickProjectDomain([
        { domain: 'shop.ru', redirectTo: null },
        { domain: 'shop.com', redirectTo: null },
      ]),
    ).toBe('shop.ru');
  });

  it('пропускает домены-редиректы: они отдают 30x, а не сайт', () => {
    expect(
      pickProjectDomain([
        { domain: 'www.shop.ru', redirectTo: 'shop.ru' },
        { domain: 'shop.ru', redirectTo: null },
      ]),
    ).toBe('shop.ru');
  });

  it('null, когда все адреса — редиректы', () => {
    expect(pickProjectDomain([{ domain: 'www.shop.ru', redirectTo: 'shop.ru' }])).toBeNull();
  });

  it('null для проекта без адресов', () => {
    expect(pickProjectDomain([])).toBeNull();
  });
});

/**
 * Иконка, вписанная прямо в разметку. Это не экзотика: ровно так объявляет
 * иконку стартовая страница, с которой начинается каждый новый сайт на
 * платформе, — а значит у СВЕЖЕГО проекта иконка есть, настоящая, и до этой
 * правки панель на её месте показывала монограмму.
 */
describe('decodeDataUriIcon', () => {
  // Тот самый href со стенда: чашка кофе как SVG, проценты вместо base64.
  const COFFEE =
    "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E" +
    "%3Ctext y='.9em' font-size='90'%3E%E2%98%95%3C/text%3E%3C/svg%3E";

  it('разбирает процентную кодировку — иконка стартовой страницы', () => {
    const icon = decodeDataUriIcon(COFFEE);
    expect(icon?.contentType).toBe('image/svg+xml');
    expect(icon?.bytes.toString('utf8')).toContain('<svg');
    // Эмодзи U+2615 приехало байт-в-байт: проценты — это БАЙТЫ, и декодировать
    // их как символы значило бы испортить всё, что не ASCII.
    expect(icon?.bytes.toString('utf8')).toContain('☕');
  });

  it('в sourceUrl уходит тип, а не сами данные', () => {
    // Колонка нужна для диагностики «почему иконка не та»; полкилобайта base64
    // в ней делают её нечитаемой ровно тогда, когда в неё смотрят.
    expect(decodeDataUriIcon(COFFEE)?.sourceUrl).toBe('data:image/svg+xml');
  });

  it('разбирает base64', () => {
    const png = Buffer.from('89504e470d0a1a0a', 'hex');
    const icon = decodeDataUriIcon(`data:image/png;base64,${png.toString('base64')}`);
    expect(icon?.contentType).toBe('image/png');
    expect(icon?.bytes.equals(png)).toBe(true);
  });

  it('параметры между типом и base64 не мешают', () => {
    const icon = decodeDataUriIcon('data:image/png;charset=utf-8;base64,aGk=');
    expect(icon?.bytes.toString('utf8')).toBe('hi');
  });

  it('тип вне белого списка не проходит — тот же список, что и у сети', () => {
    // Без этой проверки страница могла бы «выдать» за иконку что угодно:
    // байты-то приезжают из чужого HTML.
    expect(decodeDataUriIcon('data:text/html;base64,PHNjcmlwdD4=')).toBeNull();
    expect(decodeDataUriIcon('data:application/json,{}')).toBeNull();
  });

  it('пустые данные — не иконка', () => {
    expect(decodeDataUriIcon('data:image/png;base64,')).toBeNull();
  });

  it('href без запятой — не data-URI', () => {
    expect(decodeDataUriIcon('data:image/png')).toBeNull();
  });
});
