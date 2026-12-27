import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { ru } from '../i18n';

/**
 * Drift-guard (образец — categories-tab.test.ts): экраны читаются из
 * исходников через fs, БЕЗ импорта .tsx (конвенция фронт-тестов портала).
 *
 * Стережёт два сигнала о читаемости подписей, оба — тихие по своей природе,
 * то есть исчезнут незаметно, если их не пришпилить:
 * — §5.11: поле без `description` показывает сырой английский ключ, и рядом
 *   обязана гореть плашка «без подписи»;
 * — §5.13: заголовок секции «SEO» остаётся аббревиатурой, но обязан идти в
 *   паре с русским подзаголовком, объясняющим, что это за поля.
 */
const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');

describe('сигналы о подписях полей', () => {
  it('SchemaForm зажигает плашку «без подписи» рядом с КАЖДОЙ подписью (§5.11)', () => {
    const src = read('../SchemaForm.tsx');
    // Решение «есть ли подпись» — только из чистого модуля, не на месте.
    expect(src).toMatch(/import\s*\{\s*fieldLabel\s*\}\s*from\s*['"]\.\/lib\/field-label['"]/);
    // Именно присваивание, а не любое упоминание: в комментарии рядом
    // старая форма процитирована нарочно, как «было».
    expect(src).not.toMatch(/const\s+label\s*=\s*def\.description/);
    // Плашка идёт рядом с каждой отрисованной подписью: сколько мест печатают
    // `{label}`, столько же (плюс перенос строк у array-ветки) и плашек.
    const labels = src.match(/\{label\}/g)?.length ?? 0;
    const badges = src.match(/\{noLabelBadge\}/g)?.length ?? 0;
    expect(labels).toBeGreaterThan(0);
    expect(badges).toBeGreaterThanOrEqual(labels);
  });

  it('секция SEO объяснена подзаголовком, а не оставлена тремя буквами (§5.13)', () => {
    const src = read('../ProductForm.tsx');
    expect(src).toContain("t('catalogSectionSeo')");
    expect(src).toContain("t('catalogSectionSeoHint')");
    // Подзаголовок — про то, что клиент увидит, а не про «оптимизацию».
    expect(ru.catalogSectionSeoHint).toMatch(/поиск/i);
    expect(ru.catalogSectionSeoHint).toMatch(/[А-Яа-яЁё]/);
  });
});
