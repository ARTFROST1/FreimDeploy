import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expandKey, setExpanded } from '../lib/expanded-items';

describe('expandKey — раскрытость помнится по паре «коллекция + запись» (CMS-F17)', () => {
  it('одинаковые id в разных коллекциях не путаются', () => {
    expect(expandKey('stats', 'main')).not.toBe(expandKey('reviews', 'main'));
  });

  it('ключ устойчив: та же пара — тот же ключ', () => {
    expect(expandKey('stats', 'q1')).toBe(expandKey('stats', 'q1'));
  });
});

describe('setExpanded', () => {
  it('раскрывает и сворачивает карточку', () => {
    const open = setExpanded(new Set(), 'stats q1', true);
    expect([...open]).toEqual(['stats q1']);
    expect([...setExpanded(open, 'stats q1', false)]).toEqual([]);
  });

  it('раскрытых может быть несколько одновременно — в этом и была суть находки', () => {
    let s: ReadonlySet<string> = new Set();
    s = setExpanded(s, 'stats q1', true);
    s = setExpanded(s, 'stats q2', true);
    expect([...s].sort()).toEqual(['stats q1', 'stats q2']);
  });

  it('без изменения возвращает ТО ЖЕ множество (лишней перерисовки не будет)', () => {
    const s = setExpanded(new Set(), 'stats q1', true);
    expect(setExpanded(s, 'stats q1', true)).toBe(s);
    const empty: ReadonlySet<string> = new Set();
    expect(setExpanded(empty, 'stats q1', false)).toBe(empty);
  });
});

describe('Список разделов не выталкивает форму вниз (CMS-F11)', () => {
  const editor = readFileSync(join(resolve(import.meta.dirname, '..'), 'Editor.tsx'), 'utf8');

  it('перечень коллекций прокручивается сам, с ограничением по высоте', () => {
    const nav = editor.slice(editor.indexOf('<nav className='));
    const opening = nav.slice(0, nav.indexOf('>') + 1);
    expect(opening).toMatch(/max-h-\[\d+vh\]/);
    expect(opening).toMatch(/overflow-y-auto/);
  });
});

describe('Editor.tsx — проводка (drift-guard)', () => {
  const editor = readFileSync(join(resolve(import.meta.dirname, '..'), 'Editor.tsx'), 'utf8');

  it('раскрытость больше не вычисляется из выбранного элемента', () => {
    expect(editor).not.toMatch(/open=\{selected\?\.itemId === itemId\}/);
    expect(editor).toMatch(/open=\{expandedItems\.has\(/);
  });

  // Регресс на белый экран (живой прогон 2026-08-30): значение читалось из
  // события ВНУТРИ функции-обновителя состояния, а её React вызывает позже —
  // к тому моменту синтетическое событие обнулено, `e.currentTarget` равен
  // null, и падал весь рендер. Drift-guard'а «проводка написана» для этого
  // мало: код был написан правильно и не работал.
  it('значение читается из события синхронно, до setState', () => {
    const handler = editor.slice(editor.indexOf('onToggle={(e) => {'));
    const body = handler.slice(0, handler.indexOf('}}') + 2);
    expect(body).toMatch(/const isOpen = e\.currentTarget\.open;/);
    // Внутри обновителя события быть не должно вовсе.
    const updater = body.slice(body.indexOf('setExpandedItems('));
    expect(updater).not.toMatch(/currentTarget/);
  });

  it('клик по элементу на сайте по-прежнему раскрывает его карточку', () => {
    // Подсветка из iframe обязана ДОБАВЛЯТЬ запись в раскрытые, иначе
    // кросс-страничный фокус перестанет открывать нужную карточку.
    expect(editor).toMatch(/setExpandedItems\(/);
  });
});
