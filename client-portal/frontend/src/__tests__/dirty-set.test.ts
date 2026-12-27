/**
 * CMS-F30 — регресс: «Сохранить» не должна гореть над правкой, которой нет.
 *
 * Находка живая (стенд 0.3.3, коллекция «Первый экран»): правка заголовка,
 * затем Cmd+Z — точка у поля погасла, точка коллекции и «Сохранить» остались.
 * Ниже закреплены оба конца: возврат значения гасит метку, а настоящая
 * правка её не теряет.
 */
import { describe, expect, it } from 'vitest';
import { pruneCleanCollections } from '../lib/dirty-set';

describe('pruneCleanCollections (CMS-F30)', () => {
  const saved = { hero: { title: 'Было' }, faq: [{ q: 'Вопрос' }] };

  it('убирает коллекцию, чьё значение вернули к сохранённому', () => {
    const dirty = new Set(['hero']);
    const next = pruneCleanCollections(dirty, { hero: { title: 'Было' } }, saved);
    expect(next.has('hero')).toBe(false);
  });

  it('оставляет коллекцию с настоящей правкой', () => {
    const dirty = new Set(['hero']);
    const next = pruneCleanCollections(dirty, { hero: { title: 'Стало' } }, saved);
    expect(next.has('hero')).toBe(true);
  });

  it('различает коллекции по отдельности', () => {
    const dirty = new Set(['hero', 'faq']);
    const next = pruneCleanCollections(
      dirty,
      { hero: { title: 'Было' }, faq: [{ q: 'Другой' }] },
      saved,
    );
    expect([...next]).toEqual(['faq']);
  });

  it('видит правку внутри вложенной записи, а не только на верхнем уровне', () => {
    const dirty = new Set(['faq']);
    const next = pruneCleanCollections(dirty, { faq: [{ q: 'Вопрос!' }] }, saved);
    expect(next.has('faq')).toBe(true);
  });

  it('считает чистой коллекцию, где запись добавили и тут же удалили', () => {
    const dirty = new Set(['faq']);
    const next = pruneCleanCollections(dirty, { faq: [{ q: 'Вопрос' }] }, saved);
    expect(next.has('faq')).toBe(false);
  });

  it('не трогает коллекцию, которая ещё не загружена (сравнивать не с чем)', () => {
    const dirty = new Set(['reviews']);
    const next = pruneCleanCollections(dirty, { reviews: undefined }, saved);
    expect(next.has('reviews')).toBe(true);
  });

  it('возвращает ТОТ ЖЕ Set, когда убирать нечего — иначе эффект зациклится', () => {
    const dirty = new Set(['hero']);
    expect(pruneCleanCollections(dirty, { hero: { title: 'Стало' } }, saved)).toBe(dirty);
    expect(pruneCleanCollections(new Set(), {}, saved)).toBeInstanceOf(Set);
  });

  it('не падает и не чистит на пустом dirty', () => {
    const dirty = new Set<string>();
    expect([...pruneCleanCollections(dirty, { hero: { title: 'Было' } }, saved)]).toEqual([]);
  });
});
