import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { SITE, absoluteUrl } from '../site';

/**
 * Страж расхождения адресов (антипаттерн AGENT-PLAYBOOK §10.17).
 *
 * `SITE.url` питает canonical, OG-теги и JSON-LD; `site` + `base` в
 * astro.config.mjs питают sitemap и префикс всех внутренних ссылок. Разъедутся
 * — получим канонические адреса, которые ведут не туда, куда ходит краулер, и
 * заметить это по сборке невозможно: обе половины по отдельности выглядят
 * правильно. Такое расхождение уже было в этом репозитории и жило до тех пор,
 * пока его не нашли руками.
 */
const config = readFileSync(resolve(process.cwd(), 'astro.config.mjs'), 'utf-8');

function literal(name: string): string {
  const m = config.match(new RegExp(`const ${name} = '([^']+)'`));
  if (!m) throw new Error(`${name} не найден в astro.config.mjs`);
  return m[1];
}

describe('канонический адрес', () => {
  it('SITE.url собирается из origin и base конфига', () => {
    const origin = literal('SITE_ORIGIN');
    const base = literal('SITE_BASE');
    const expected = `${origin}${base === '/' ? '' : base}`;
    expect(SITE.url).toBe(expected);
  });

  it('не заканчивается слэшем — иначе absoluteUrl задваивает его', () => {
    expect(SITE.url.endsWith('/')).toBe(false);
    expect(absoluteUrl('/')).toBe(`${SITE.url}/`);
    expect(absoluteUrl('/terms/')).toBe(`${SITE.url}/terms/`);
  });

  it('карта сайта в robots.txt указывает на тот же хост', () => {
    const robots = readFileSync(resolve(process.cwd(), 'public/robots.txt'), 'utf-8');
    expect(robots).toContain(`Sitemap: ${SITE.url}/sitemap-index.xml`);
  });
});
