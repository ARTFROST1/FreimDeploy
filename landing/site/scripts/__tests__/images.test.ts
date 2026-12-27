import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Рот-гвард картинок из `src/assets`. Читает СОБРАННЫЙ dist/ — гоняется
 * после `npm run build` (см. docs/CMS-BUILDING.md шаг 7). Ловит два регресса:
 * (1) кто-то вернул CMS-картинку в public/ или сломал резолвер — на странице
 * снова сырой /images/cms/…; (2) <ContentImage> потерял srcset и мобильный
 * получает оригинал.
 *
 * ЧИТАЕТ /ui-kit/, а не главную: лендинг — единственная публичная страница, и
 * её иллюстрации меняются вместе с контентом, а на служебной витрине каждый
 * примитив смонтирован с реальными ассетами по ключам реестра
 * (`src/pages/ui-kit/index.astro` → `IMG`), поэтому она и есть постоянная
 * точка наблюдения за конвейером astro:assets.
 */
const distFile = (p: string) => resolve(process.cwd(), 'dist', p);

let kit = '';

beforeAll(() => {
  const file = distFile('ui-kit/index.html');
  if (!existsSync(file)) throw new Error('dist/ui-kit/index.html не найден — прогоните `npm run build`');
  kit = readFileSync(file, 'utf-8');
});

describe('картинки реестра src/assets', () => {
  it('рендерятся из _astro (оптимизированы), а не из public/images/cms', () => {
    expect(kit).not.toContain('/images/cms/');
    // Сайт отдаётся с подпутём (`base` в astro.config.mjs), поэтому путь к
    // оптимизированному ассету выглядит как `/FreimDeploy/_astro/…`. Страж
    // смотрит на сегмент `/_astro/`, а не на префикс от корня — иначе он
    // падал бы при каждой смене базового пути, ничего не поймав по существу.
    const optimized = kit.match(/<img[^>]+src="[^"]*\/_astro\/[^"]+"/g) ?? [];
    expect(optimized.length).toBeGreaterThanOrEqual(2);
  });

  it('отдают srcset для растровых картинок', () => {
    const withSrcset = kit.match(/<img[^>]+srcset="[^"]*\/_astro\/[^"]*"/gi) ?? [];
    expect(withSrcset.length).toBeGreaterThanOrEqual(2);
  });

  it('задают sizes рядом со srcset (finding I3)', () => {
    const withSizes = kit.match(/<img[^>]+srcset="[^"]*"[^>]+sizes="[^"]+"/gi) ?? [];
    expect(withSizes.length).toBeGreaterThanOrEqual(1);
  });

  it('задают честные width/height — нет CLS-регресса (finding I2)', () => {
    const withDims = kit.match(/<img[^>]+srcset="[^"]*_astro[^"]*"[^>]*width="\d+"[^>]*height="\d+"/gi) ?? [];
    expect(withDims.length).toBeGreaterThanOrEqual(1);
  });
});
