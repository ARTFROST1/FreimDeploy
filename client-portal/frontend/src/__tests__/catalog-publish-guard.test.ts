/**
 * CMS-F32 — СТОРОЖ ПО ИСХОДНИКУ (условие `disabled` живёт в .tsx, а
 * фронт-тесты портала .tsx не импортируют: react на этапе тестов CI не
 * установлен).
 *
 * Что закрепляем и почему именно так.
 *
 * Товар, чья категория удалена или стала развилкой (обзавелась
 * подкатегориями), ломает сборку сайта: стартер проверяет ссылки и падает с
 * явной ошибкой «товар "X" ссылается на несуществующую категорию "Y"».
 * Проверено на живом стенде 31.08.2026 — деплой ушёл в `failed` именно на
 * ней. Портал же принимал такой товар с ответом 200 «сохранено»: поле
 * показывало предупреждение, но обе кнопки оставались активными.
 *
 * Запирается ИМЕННО публикация. Сборка отбрасывает черновики ДО проверки
 * ссылок (`buildCatalogPaths`: `products.filter((p) => !p.data.draft)`, а
 * цикл проверки идёт уже по `liveProducts`), поэтому черновик с негодной
 * категорией сборку не роняет. Запереть и его значило бы не дать клиенту
 * отложить товар, пока он приводит категории в порядок, — и это было бы
 * хуже исходной проблемы.
 */
import { describe, it, expect } from 'vitest';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const fs = require('node:fs') as typeof import('node:fs');

const src = fs.readFileSync(new URL('../ProductForm.tsx', import.meta.url), 'utf8');
const layout = fs.readFileSync(new URL('../CatalogLayout.tsx', import.meta.url), 'utf8');

/** Кусок разметки одной кнопки — от её `<Button` до закрывающего `</Button>`. */
function buttonBlock(labelKey: string): string {
  const marker = `{t('${labelKey}')}`;
  const end = src.indexOf(marker);
  expect(end, `не нашёл кнопку ${labelKey}`).toBeGreaterThan(-1);
  const start = src.lastIndexOf('<Button', end);
  expect(start).toBeGreaterThan(-1);
  return src.slice(start, end);
}

describe('Каталог: негодная категория запирает публикацию (CMS-F32)', () => {
  it('«Опубликовать» учитывает categoryBlocksPublish', () => {
    expect(buttonBlock('catalogPublish')).toContain('categoryBlocksPublish');
  });

  it('«Сохранить черновик» НЕ заперт — сборка черновики не проверяет', () => {
    expect(buttonBlock('catalogSaveDraft')).not.toContain('categoryBlocksPublish');
  });

  it('у запертой кнопки есть русское объяснение, а не немой disabled', () => {
    const block = buttonBlock('catalogPublish');
    expect(block).toContain("t('catalogPublishBlockedCategory')");
  });

  it('слой питает проп тем же признаком, что рисует предупреждение у поля', () => {
    // Иначе кнопка и подпись под полем разошлись бы: клиент видит
    // предупреждение и активную кнопку — ровно та находка, что чинится.
    expect(layout).toContain('categoryBlocksPublish={categoryIsForkOrMissing}');
    expect(layout).toContain("'/category': t('catalogCategoryForkWarning')");
  });
});
