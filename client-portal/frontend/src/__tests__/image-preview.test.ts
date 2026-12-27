import { describe, it, expect } from 'vitest';
import { publicPreviewUrl, resolvePreview } from '../image-preview';

describe('resolvePreview', () => {
  it('resolves a registry key through the portal endpoint', () => {
    expect(resolvePreview('cms/a-b.png')).toBe('/api/content/asset?key=cms%2Fa-b.png');
  });

  // CMS-F20. Раньше здесь ожидался адрес НА САЙТЕ клиента
  // (`https://client.example/images/placeholder.svg`), и тест был зелёный:
  // адрес и правда собирался верно. Загрузить его браузер всё равно не давал —
  // CSP портала (`img-src 'self' data: blob:`) не пускает чужой источник, и на
  // живом стенде в консоли лежали ошибки, а в списке товаров — битая заглушка.
  // Тот же класс, что CMS-F19: тест подтверждал, что код НАПИСАН, а не что он
  // работает. Теперь и адрес свой, и проверять есть что.
  it('картинку из public/ ведёт через собственный прокси, а не на домен сайта', () => {
    expect(resolvePreview('/images/placeholder.svg')).toBe(
      '/api/content/asset?key=images%2Fplaceholder.svg&root=public',
    );
  });

  it('ни одна ветка не ведёт на чужой домен, кроме уже абсолютного URL', () => {
    for (const value of ['cms/a.png', '/images/a.png', '']) {
      const url = resolvePreview(value);
      expect(url === '' || url.startsWith('/api/content/asset?'), `${value} → ${url}`).toBe(true);
    }
  });

  it('resolves an already-absolute external URL as-is', () => {
    expect(resolvePreview('https://external.com/img.png')).toBe('https://external.com/img.png');
  });

  it('resolves a draft upload as a session-cache blob URL', () => {
    const cache = new Map([
      ['fd-upload://x.png', { file: new File([], 'x.png'), url: 'blob:local' }],
    ]);
    expect(resolvePreview('fd-upload://x.png', cache)).toBe('blob:local');
  });

  it('resolves an empty/unrecognized value as an empty string (form placeholder)', () => {
    expect(resolvePreview('')).toBe('');
    expect(resolvePreview(undefined)).toBe('');
  });
});

describe('publicPreviewUrl (CMS-F20)', () => {
  it('срезает ведущий слэш — ключ эндпоинта относителен корню public/', () => {
    expect(publicPreviewUrl('/images/a.png')).toBe(
      '/api/content/asset?key=images%2Fa.png&root=public',
    );
  });

  it('срезает и повторяющиеся слэши — иначе ключ уедет в `public//…`', () => {
    expect(publicPreviewUrl('//images/a.png')).toBe(
      '/api/content/asset?key=images%2Fa.png&root=public',
    );
  });

  it('экранирует пробелы и кириллицу в имени файла', () => {
    expect(publicPreviewUrl('/images/моё фото.png')).toContain(
      encodeURIComponent('images/моё фото.png'),
    );
  });
});
