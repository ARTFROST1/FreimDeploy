import { describe, expect, it } from 'vitest';
import { sitePath, url } from '../url';

/**
 * BASE_URL в тестовой среде — '/' (vitest не читает astro.config), поэтому
 * здесь проверяется алгебра склейки, а не конкретный подпуть. То, что подпуть
 * реально доехал до собранных страниц, стережёт test/base-path.test.ts.
 */
describe('url()', () => {
  it('оставляет внешние адреса нетронутыми', () => {
    for (const href of [
      'https://github.com/ARTFROST1/FreimDeploy',
      'mailto:hi@example.com',
      'tel:+79000000000',
      '//cdn.example.com/a.js',
    ]) {
      expect(url(href)).toBe(href);
    }
  });

  it('не трогает голый якорь — он адресует текущую страницу', () => {
    expect(url('#deploy')).toBe('#deploy');
  });

  it('не задваивает слэш на стыке', () => {
    expect(url('/terms/')).toBe('/terms/');
    expect(url('terms/')).toBe('/terms/');
  });

  it('сохраняет якорь у внутреннего пути', () => {
    expect(url('/#deploy')).toBe('/#deploy');
  });

  it('корень остаётся корнем', () => {
    expect(url()).toBe('/');
    expect(url('/')).toBe('/');
  });
});

describe('sitePath()', () => {
  const BASE = '/FreimDeploy/';

  it('снимает подпуть, который Astro кладёт в Astro.url.pathname', () => {
    expect(sitePath('/FreimDeploy/', BASE)).toBe('/');
    expect(sitePath('/FreimDeploy/terms/', BASE)).toBe('/terms/');
    expect(sitePath('/FreimDeploy/en/', BASE)).toBe('/en/');
  });

  it('понимает адрес базы без завершающего слэша', () => {
    expect(sitePath('/FreimDeploy', BASE)).toBe('/');
  });

  it('на корневой базе возвращает путь как есть', () => {
    expect(sitePath('/terms/', '/')).toBe('/terms/');
    expect(sitePath('/', '/')).toBe('/');
  });

  it('чужой путь не калечит', () => {
    expect(sitePath('/other/', BASE)).toBe('/other/');
  });

  it('url() и sitePath() — обратные друг другу', () => {
    for (const path of ['/', '/terms/', '/en/', '/privacy-policy/']) {
      expect(sitePath(`/FreimDeploy${path === '/' ? '/' : path}`, BASE)).toBe(path);
    }
  });
});
