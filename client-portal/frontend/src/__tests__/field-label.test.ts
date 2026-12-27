import { describe, it, expect } from 'vitest';
import { fieldLabel } from '../lib/field-label';
import { ru } from '../i18n';

/**
 * §5.11: поле без `description` показывало клиенту сырой английский ключ —
 * нарушение «ни одной английской строки на RU-сервере» (TEST-PLAN §9), и
 * нарушение тихое: ключ выглядит как обычная подпись.
 */
describe('fieldLabel', () => {
  it('подпись из схемы — как было', () => {
    expect(fieldLabel('Заголовок', 'title')).toEqual({ text: 'Заголовок', unlabeled: false });
  });

  it('нет подписи — показываем ключ И поднимаем флаг', () => {
    expect(fieldLabel(undefined, 'metaTitle')).toEqual({ text: 'metaTitle', unlabeled: true });
  });

  it('пустая подпись — то же самое, что её отсутствие', () => {
    expect(fieldLabel('', 'leadTime').unlabeled).toBe(true);
    expect(fieldLabel('   ', 'leadTime').unlabeled).toBe(true);
  });

  it('не-строка в description не притворяется подписью', () => {
    expect(fieldLabel(42, 'price').unlabeled).toBe(true);
    expect(fieldLabel(null, 'price').text).toBe('price');
  });

  it('сама плашка и её пояснение — по-русски (TEST-PLAN §9)', () => {
    expect(ru.fieldNoLabel).toMatch(/[А-Яа-яЁё]/);
    expect(ru.fieldNoLabelHint).toMatch(/[А-Яа-яЁё]/);
  });
});
