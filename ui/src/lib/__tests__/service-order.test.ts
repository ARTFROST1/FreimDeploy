import { describe, it, expect } from 'vitest';

import { moveItem, sameOrder, SERVICE_ORDER_NOTE } from '../service-order';

describe('moveItem', () => {
  it('переносит вниз', () => {
    expect(moveItem(['a', 'b', 'c'], 0, 2)).toEqual(['b', 'c', 'a']);
  });

  it('переносит вверх', () => {
    expect(moveItem(['a', 'b', 'c'], 2, 0)).toEqual(['c', 'a', 'b']);
  });

  it('перестановка на себя ничего не меняет', () => {
    expect(moveItem(['a', 'b'], 1, 1)).toEqual(['a', 'b']);
  });

  it('вход не мутируется', () => {
    const input = ['a', 'b', 'c'];
    moveItem(input, 0, 2);
    expect(input).toEqual(['a', 'b', 'c']);
  });

  it('координаты вне списка возвращают исходный порядок, а не бросают', () => {
    // Это координаты мыши, а не ошибка программиста: упавший onDrop оставил бы
    // список в неопределённом виде.
    expect(moveItem(['a', 'b'], -1, 0)).toEqual(['a', 'b']);
    expect(moveItem(['a', 'b'], 0, 5)).toEqual(['a', 'b']);
    expect(moveItem([], 0, 0)).toEqual([]);
  });
});

describe('sameOrder', () => {
  it('одинаковые списки', () => {
    expect(sameOrder(['a', 'b'], ['a', 'b'])).toBe(true);
  });

  it('переставленные — разные', () => {
    expect(sameOrder(['a', 'b'], ['b', 'a'])).toBe(false);
  });

  it('разной длины — разные', () => {
    expect(sameOrder(['a'], ['a', 'b'])).toBe(false);
  });
});

describe('SERVICE_ORDER_NOTE', () => {
  it('называет ОБЕ половины правды: файл перетрёт, без файла — нет', () => {
    // Полуправда здесь стоит дороже молчания: владелец, чей репозиторий несёт
    // services[], иначе решит, что панель потеряла его перестановку.
    expect(SERVICE_ORDER_NOTE).toContain('frostdeploy.json');
    expect(SERVICE_ORDER_NOTE).toContain('перезапишет');
    expect(SERVICE_ORDER_NOTE).toContain('Без файла');
    expect(SERVICE_ORDER_NOTE).toContain('главный');
  });
});
