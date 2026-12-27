import { describe, it, expect } from 'vitest';
import { isMachineId, nextIdFromTitle, titleFieldOf } from '../lib/auto-id';

/**
 * §5.3: id новой категории предлагался машинным (`categories-4`,
 * `categories-a1b2c3`). Поле редактируемо, но клиент-мебельщик латинский
 * идентификатор придумывать не станет — и машинная строка уезжает в маршруты
 * сайта и в `parent` других категорий, то есть переживает всё остальное.
 */
describe('titleFieldOf', () => {
  it('у категорий это name, у товаров title', () => {
    expect(titleFieldOf({ id: {}, name: {}, parent: {} })).toBe('name');
    expect(titleFieldOf({ id: {}, title: {}, price: {} })).toBe('title');
  });

  it('name важнее title, если объявлены оба', () => {
    expect(titleFieldOf({ name: {}, title: {} })).toBe('name');
  });

  it('схема без названия — null, подхватывать нечего', () => {
    expect(titleFieldOf({ id: {}, price: {} })).toBeNull();
    expect(titleFieldOf(undefined)).toBeNull();
  });
});

describe('isMachineId', () => {
  it('узнаёт обе формы nextId', () => {
    expect(isMachineId('categories', 'categories-4')).toBe(true);
    expect(isMachineId('categories', 'categories-a1b2c3')).toBe(true);
  });

  it('и не трогает человеческий id', () => {
    expect(isMachineId('categories', 'furnitura')).toBe(false);
    expect(isMachineId('categories', 'categories-furnitura')).toBe(false);
    expect(isMachineId('categories', 'reviews-2')).toBe(false);
    expect(isMachineId('categories', undefined)).toBe(false);
  });
});

describe('nextIdFromTitle', () => {
  const base = {
    isNew: true,
    idTouched: false,
    collection: 'categories',
    currentId: 'categories-4',
    takenIds: new Set<string>(),
  };

  it('имя даёт транслит-кандидат', () => {
    expect(nextIdFromTitle({ ...base, title: 'Фурнитура' })).toBe('furnitura');
  });

  it('занятый кандидат разводится суффиксом, как slug товара', () => {
    expect(nextIdFromTitle({ ...base, title: 'Фурнитура', takenIds: new Set(['furnitura']) })).toBe(
      'furnitura-2',
    );
  });

  it('id, введённый руками, не перебивается', () => {
    expect(nextIdFromTitle({ ...base, idTouched: true, title: 'Фурнитура' })).toBeNull();
    expect(nextIdFromTitle({ ...base, currentId: 'moya-kategoriya', title: 'Ф' })).toBeNull();
  });

  it('сохранённая запись не трогается вовсе — её id неизменяем', () => {
    expect(nextIdFromTitle({ ...base, isNew: false, title: 'Фурнитура' })).toBeNull();
  });

  it('пустое и непереводимое имя оставляет машинный id', () => {
    expect(nextIdFromTitle({ ...base, title: '   ' })).toBeNull();
    expect(nextIdFromTitle({ ...base, title: '!!!' })).toBeNull();
    expect(nextIdFromTitle({ ...base, title: 42 })).toBeNull();
  });

  it('повторный вызов с тем же результатом ничего не меняет', () => {
    expect(nextIdFromTitle({ ...base, currentId: 'furnitura', title: 'Фурнитура' })).toBeNull();
  });
});
