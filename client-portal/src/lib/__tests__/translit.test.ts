import { describe, it, expect } from 'vitest';
import { slugify, uniqueSlug } from '../translit.js';

describe('slugify', () => {
  it('transliterates Russian to Latin with standard GOST-like mapping', () => {
    expect(slugify('Окно «Стандарт» 70 мм')).toBe('okno-standart-70-mm');
  });

  it('handles complex Cyrillic characters: щ→sch, ё→yo', () => {
    expect(slugify('Щётка & ёж')).toBe('schyotka-yozh');
  });

  it('returns empty string for input with only non-alphanumeric characters', () => {
    expect(slugify('   ---   ')).toBe('');
  });

  it('truncates to 64 characters', () => {
    expect(slugify('a'.repeat(100))).toHaveLength(64);
    expect(slugify('a'.repeat(100))).toBe('a'.repeat(64));
  });

  it('converts to lowercase', () => {
    expect(slugify('HELLO World')).toBe('hello-world');
  });

  it('handles mixed case and Cyrillic', () => {
    expect(slugify('ПривЕТ МИР')).toBe('privet-mir');
  });

  it('collapses multiple consecutive dashes into one', () => {
    expect(slugify('hello---world')).toBe('hello-world');
  });

  it('removes leading and trailing dashes', () => {
    expect(slugify('---hello-world---')).toBe('hello-world');
  });

  it('preserves alphanumeric characters and single dashes', () => {
    expect(slugify('item-123-test')).toBe('item-123-test');
  });

  it('removes trailing dashes created by truncation', () => {
    // Create text that will have a dash at position 64 after processing
    // 'a' repeated 63 times, then multiple dashes, which collapse to 1 dash, then 'b'
    const textWithTrailingDash = 'a'.repeat(63) + '---' + 'b'.repeat(5);
    const result = slugify(textWithTrailingDash);
    expect(result).not.toMatch(/-$/);
    expect(result.length).toBeLessThanOrEqual(64);
    expect(result).toMatch(/^[a-z0-9-]*[a-z0-9]$/);
  });

  it('handles uppercase Cyrillic characters: Ёж Щука', () => {
    expect(slugify('Ёж Щука')).toBe('yozh-schuka');
  });
});

describe('uniqueSlug', () => {
  it('returns base slug if not in existing set', () => {
    expect(uniqueSlug('Окно', new Set())).toBe('okno');
  });

  it('appends -2 for first collision', () => {
    expect(uniqueSlug('Окно', new Set(['okno']))).toBe('okno-2');
  });

  it('appends -3 for second collision', () => {
    expect(uniqueSlug('Окно', new Set(['okno', 'okno-2']))).toBe('okno-3');
  });

  it('returns "item" if base slug is empty', () => {
    expect(uniqueSlug('###', new Set())).toBe('item');
  });

  it('generates unique slug even if "item" is taken', () => {
    expect(uniqueSlug('###', new Set(['item']))).toBe('item-2');
  });

  it('continues numbering correctly with multiple collisions', () => {
    expect(uniqueSlug('Test', new Set(['test', 'test-2', 'test-3']))).toBe('test-4');
  });

  it('stays within 64 chars when appending collision suffix to max-length base', () => {
    // Create a base slug that is exactly 64 characters
    const maxLengthBase = 'a'.repeat(64);
    const result = uniqueSlug(maxLengthBase, new Set([maxLengthBase]));

    // Result should be ≤64 chars and match the slug regex
    expect(result.length).toBeLessThanOrEqual(64);
    expect(result).toMatch(/^[a-z0-9-]{1,64}$/);
    expect(result).not.toBe(maxLengthBase);
  });
});
