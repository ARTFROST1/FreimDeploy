import { describe, it, expect } from 'vitest';
import { itemKey, newItemKey } from '../lib/item-key';

/**
 * §5.3: ключи новых и сохранённых записей жили в ОДНОМ пространстве имён
 * (`new-${idx}` против `itemId`), а `new-3` — законный id по паттерну
 * `^[a-z0-9-]+$`. Столкновение давало React один узел на две разные записи.
 */
describe('itemKey', () => {
  it('сохранённая запись с id «new-3» не сталкивается с новой строкой №3', () => {
    expect(itemKey(false, 7, 'new-3')).not.toBe(itemKey(true, 3, null));
  });

  it('ни один законный id не может выглядеть как ключ новой записи', () => {
    // Паттерн id из SchemaForm: только строчная латиница, цифры и дефис.
    const legalIds = ['new-3', 'new', 'newx', 'categories-1', 'a', '3'];
    for (const id of legalIds) {
      expect(itemKey(false, 0, id).startsWith('new:')).toBe(false);
    }
  });

  it('у новой записи ключ зависит от индекса, а не от id — иначе ремоунт на каждый символ', () => {
    expect(itemKey(true, 2, 'stu')).toBe(itemKey(true, 2, 'stul'));
  });

  it('у сохранённой — от id, а не от позиции в списке', () => {
    expect(itemKey(false, 0, 'stul')).toBe(itemKey(false, 5, 'stul'));
  });

  it('сохранённая запись без строкового id всё равно получает ключ', () => {
    expect(itemKey(false, 4, null)).toBe('id:4');
    expect(itemKey(false, 4, undefined)).toBe('id:4');
  });

  it('newItemKey совпадает с React-ключом новой записи — один Set на двоих', () => {
    expect(newItemKey(3)).toBe(itemKey(true, 3, null));
  });
});
