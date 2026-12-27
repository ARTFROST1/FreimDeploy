import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

// Drift guard (образец — catalog-split.test.ts): медиа-полосы (каталог-UX
// A4, спека D4) читаются прямо из исходников через fs, БЕЗ импорта .tsx —
// CI-шаг юнит-тестов идёт до установки фронтовых зависимостей (react), см.
// lib/route.ts. Ловит регрессии: кто-то возвращает FieldInput-ветки картинок
// в секцию «Медиа», заводит локальные копии чистой логики в .tsx мимо lib/*
// или уводит загрузку с существующего uploadImage-протокола.

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');

describe('медиа-полосы (каталог-UX A4)', () => {
  it('ProductForm рендерит секцию «Медиа» через MediaLanes, не через FieldInput', () => {
    const src = read('../ProductForm.tsx');
    expect(src).toMatch(/import\s*\{\s*MediaLanes\s*\}\s*from\s*['"]\.\/MediaLanes['"]/);
    expect(src).toMatch(/<MediaLanes\b/);
    // Тело MediaSection больше не перебирает image-поля renderField'ом.
    const mediaSection = src.slice(src.indexOf('function MediaSection'));
    expect(mediaSection).not.toMatch(/renderField/);
  });

  it('MediaLanes перекладывает ТОЛЬКО через чистую модель lib/media-lanes', () => {
    const src = read('../MediaLanes.tsx');
    for (const fn of [
      'buildLanes',
      'lanesValue',
      'moveToLane',
      'reorderInLane',
      'removeItems',
      'addUploads',
    ]) {
      // Импортируется из lib…
      expect(src).toMatch(
        new RegExp(
          `import\\s*\\{[^}]*\\b${fn}\\b[^}]*\\}\\s*from\\s*['"]\\./lib/media-lanes['"]`,
          's',
        ),
      );
      // …и не переопределяется локально.
      expect(src).not.toMatch(new RegExp(`function ${fn}\\b`));
    }
  });

  it('план пачки и маппинг drop-позиций — из lib (тестируемая логика вне .tsx)', () => {
    const src = read('../MediaLanes.tsx');
    expect(src).toMatch(
      /import\s*\{[^}]*planUploads[^}]*\}\s*from\s*['"]\.\/lib\/upload-queue['"]/s,
    );
    expect(src).toMatch(/import\s*\{[^}]*planDrop[^}]*\}\s*from\s*['"]\.\/lib\/dnd-position['"]/s);
    expect(src).not.toMatch(/function planUploads\b/);
    expect(src).not.toMatch(/function planDrop\b/);
  });

  it('загрузка — существующим uploadImage (протокол не менялся), превью — resolvePreview', () => {
    const src = read('../MediaLanes.tsx');
    expect(src).toMatch(/import\s*\{\s*uploadImage\s*\}\s*from\s*['"]\.\/api['"]/);
    expect(src).toMatch(/resolvePreview/);
    // Никакого собственного fetch к /api/content/upload мимо api.ts.
    expect(src).not.toMatch(/fetch\(/);
  });
});

/**
 * CMS-F23 (живой прогон 2026-08-31, §10.3) — загрузка фото в каталоге не
 * работала ВООБЩЕ: выбор файлов не давал ни запроса, ни плиток, ни ошибки.
 *
 * Обработчик брал `const list = e.target.files`, затем сбрасывал
 * `e.target.value = ''` и только потом отдавал `list` дальше. `FileList` —
 * живая ссылка на инпут, а не снимок: сброс значения опустошает её же.
 * Проверено опытом в браузере стенда: у списка из 2 файлов после
 * `input.value = ''` длина стала 0, причём это ТОТ ЖЕ объект.
 *
 * Честно о природе этих тестов: поймать саму DOM-семантику здесь нельзя —
 * .tsx не импортируется (CI-ловушка выше), а jsdom живой FileList не
 * воспроизводит. Поэтому ниже — стражи по исходнику: они запрещают вернуть
 * опасный порядок действий. Настоящим доказательством работоспособности
 * остаётся клик в браузере (урок CMS-F19: код бывает написан правильно и не
 * работать), и он в цикле проверки после релиза.
 */
describe('MediaLanes — выбранные файлы переживают сброс поля (CMS-F23)', () => {
  const src = read('../MediaLanes.tsx');
  const handler = (() => {
    const i = src.indexOf('onChange={(e) => {');
    return src.slice(i, src.indexOf('}}', i) + 2);
  })();

  it('копия списка снимается до сброса значения', () => {
    const copyAt = handler.indexOf('Array.from(e.target.files');
    const resetAt = handler.indexOf("e.target.value = ''");
    expect(copyAt).toBeGreaterThan(-1);
    expect(resetAt).toBeGreaterThan(-1);
    expect(copyAt).toBeLessThan(resetAt);
  });

  it('дальше по коду уходит массив, а не живой FileList', () => {
    expect(handler).not.toMatch(/handleFiles\([^)]*e\.target\.files/);
    expect(handler).toMatch(/handleFiles\(lane\.key,\s*files\)/);
  });

  it('handleFiles принимает File[] — тип не даёт снова передать FileList', () => {
    expect(src).toMatch(/handleFiles\s*=\s*async\s*\(laneKey:\s*string,\s*files:\s*File\[\]\)/);
    expect(src).not.toMatch(/fileList:\s*FileList/);
  });
});

describe('Файловый пикер не предлагает SVG (CMS-F24)', () => {
  for (const file of ['../MediaLanes.tsx', '../SchemaForm.tsx']) {
    it(`${file}: image/svg+xml убран из accept`, () => {
      const src = read(file);
      const accepts = src.match(/accept="[^"]*"/g) ?? [];
      expect(accepts.length).toBeGreaterThan(0);
      for (const a of accepts) expect(a).not.toContain('svg');
    });
  }
});
