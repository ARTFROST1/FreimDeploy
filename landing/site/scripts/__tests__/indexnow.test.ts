/**
 * IndexNow: файл ключа объявляется там, где он ЛЕЖИТ.
 *
 * ЗАЧЕМ. Протокол требует, чтобы по адресу `keyLocation` реально отдавался
 * файл с ключом, — иначе поисковик отвечает отказом и ничего не переобходит.
 * Пингер брал этот адрес из КОРНЯ ХОСТА, а сайт живёт подпутём
 * (`artfrost1.github.io/FreimDeploy/`): положить файл в корень нельзя, там
 * чужой хост. Протокол это предусматривает — ключ в подкаталоге авторизует
 * адреса того же подкаталога, — но адрес надо считать по сайту, а не по хосту.
 *
 * Ошибка была НЕВИДИМОЙ вдвойне: пинг уходит из postbuild, ответ печатался
 * трёхзначным кодом без текста, а «страницы не переобходятся» — это молчание,
 * а не поломка. Поэтому чистая половина вынесена в `siteRoot()` и покрыта
 * здесь, а не проверяется глазами в логе сборки.
 */
import { describe, expect, it } from 'vitest';
import { siteRoot } from '../indexnow-notify.mjs';

describe('корень сайта для keyLocation', () => {
  it('сайт на подпути: общий каталог всех адресов', () => {
    expect(
      siteRoot([
        'https://artfrost1.github.io/FreimDeploy/',
        'https://artfrost1.github.io/FreimDeploy/docs/',
        'https://artfrost1.github.io/FreimDeploy/en/',
      ]),
    ).toBe('https://artfrost1.github.io/FreimDeploy/');
  });

  it('свой домен: корень хоста', () => {
    expect(siteRoot(['https://freim.work/', 'https://freim.work/docs/'])).toBe(
      'https://freim.work/',
    );
  });

  it('единственный адрес — его собственный каталог', () => {
    expect(siteRoot(['https://example.com/site/page/'])).toBe('https://example.com/site/page/');
  });

  it('общего подкаталога нет — остаётся корень', () => {
    expect(siteRoot(['https://example.com/a/', 'https://example.com/b/'])).toBe(
      'https://example.com/',
    );
  });

  it('адрес ключа складывается в реальный файл', () => {
    const root = siteRoot(['https://artfrost1.github.io/FreimDeploy/']);
    expect(new URL('abc123.txt', root).href).toBe(
      'https://artfrost1.github.io/FreimDeploy/abc123.txt',
    );
  });
});
