import { describe, it, expect } from 'vitest';
import { buildCategoryOptions } from '../lib/category-options';

/**
 * B1 (final review): before this, `buildCategoryOptions` had a single
 * unfiltered mode — a product's `category` picker could offer a category
 * that itself has children (no page for that on the live site), and a
 * category's own `parent` picker could offer a NON-root category (the
 * astro-starter build caps the tree at two levels and throws) or even the
 * category being edited itself. Both let the portal accept a combination
 * that built fine in the portal and then failed astro's own build. These
 * tests cover the two new modes plus the still-default unfiltered tree.
 */

const FLAT_CATEGORIES = [
  { id: 'mebel', name: 'Мебель' },
  { id: 'divany', name: 'Диваны', parent: 'mebel' },
  { id: 'kresla', name: 'Кресла', parent: 'mebel' },
  { id: 'svet', name: 'Свет' },
  { id: 'orphan', name: 'Сирота', parent: 'does-not-exist' },
];

describe('buildCategoryOptions', () => {
  describe('default (unfiltered tree) — no mode', () => {
    it('lists every category, root-then-children, orphans appended at the end', () => {
      const options = buildCategoryOptions(FLAT_CATEGORIES);
      expect(options).toEqual([
        { id: 'mebel', name: 'Мебель', depth: 0 },
        { id: 'divany', name: 'Диваны', depth: 1 },
        { id: 'kresla', name: 'Кресла', depth: 1 },
        { id: 'svet', name: 'Свет', depth: 0 },
        { id: 'orphan', name: 'Сирота', depth: 0 },
      ]);
    });

    it('returns [] for anything that is not an array (undefined, null, a non-array value)', () => {
      expect(buildCategoryOptions(undefined)).toEqual([]);
      expect(buildCategoryOptions(null)).toEqual([]);
      expect(buildCategoryOptions('not-an-array')).toEqual([]);
      expect(buildCategoryOptions({})).toEqual([]);
    });

    it('drops malformed entries (missing id/name) without throwing', () => {
      const options = buildCategoryOptions([
        { id: 'ok', name: 'ОК' },
        { id: 'no-name' },
        { name: 'no-id' },
        null,
        'not-an-object',
      ]);
      expect(options).toEqual([{ id: 'ok', name: 'ОК', depth: 0 }]);
    });
  });

  describe("mode: 'leaf' — productSchema.category", () => {
    it('drops every category that has children, keeping every childless one', () => {
      const options = buildCategoryOptions(FLAT_CATEGORIES, { mode: 'leaf' });
      // `mebel` has children (divany, kresla) — excluded. Everything else
      // (the two children, the childless root `svet`, and the orphan) has
      // no children of its own and stays.
      expect(options.map((o) => o.id)).toEqual(['divany', 'kresla', 'svet', 'orphan']);
      expect(options).not.toContainEqual(expect.objectContaining({ id: 'mebel' }));
    });

    it('keeps the full tree when no category has children (every root is a leaf)', () => {
      const noChildren = [
        { id: 'a', name: 'A' },
        { id: 'b', name: 'B' },
      ];
      expect(buildCategoryOptions(noChildren, { mode: 'leaf' })).toEqual([
        { id: 'a', name: 'A', depth: 0 },
        { id: 'b', name: 'B', depth: 0 },
      ]);
    });

    it('excludes every parent when a category has multiple children (no false negatives)', () => {
      const twoParents = [
        { id: 'p1', name: 'P1' },
        { id: 'p1-child', name: 'P1 child', parent: 'p1' },
        { id: 'p2', name: 'P2' },
        { id: 'p2-child', name: 'P2 child', parent: 'p2' },
        { id: 'leaf-root', name: 'Leaf root' },
      ];
      const options = buildCategoryOptions(twoParents, { mode: 'leaf' });
      expect(options.map((o) => o.id).sort()).toEqual(['p1-child', 'p2-child', 'leaf-root'].sort());
    });

    it('returns [] for a missing/non-array categories value, same as the default mode', () => {
      expect(buildCategoryOptions(undefined, { mode: 'leaf' })).toEqual([]);
    });
  });

  describe("mode: 'parent' — categorySchema.parent", () => {
    it('offers only root categories (categories with no parent of their own)', () => {
      const options = buildCategoryOptions(FLAT_CATEGORIES, { mode: 'parent' });
      // `divany`/`kresla` have a parent themselves — excluded. `orphan`'s
      // `parent` doesn't resolve to anything real, but `orphan` ITSELF still
      // has a `parent` key set, so it's excluded too — only genuinely
      // parent-less categories qualify.
      expect(options).toEqual([
        { id: 'mebel', name: 'Мебель', depth: 0 },
        { id: 'svet', name: 'Свет', depth: 0 },
      ]);
    });

    it('excludes the category being edited via excludeId (a category cannot be its own parent)', () => {
      const options = buildCategoryOptions(FLAT_CATEGORIES, {
        mode: 'parent',
        excludeId: 'mebel',
      });
      expect(options).toEqual([{ id: 'svet', name: 'Свет', depth: 0 }]);
    });

    it('excludeId that names a non-root category is a no-op (it was never offered anyway)', () => {
      const options = buildCategoryOptions(FLAT_CATEGORIES, {
        mode: 'parent',
        excludeId: 'divany',
      });
      expect(options).toEqual([
        { id: 'mebel', name: 'Мебель', depth: 0 },
        { id: 'svet', name: 'Свет', depth: 0 },
      ]);
    });

    it('returns [] when every category has a parent (no root to offer)', () => {
      const allChildren = [
        { id: 'a', name: 'A', parent: 'ghost-1' },
        { id: 'b', name: 'B', parent: 'ghost-2' },
      ];
      expect(buildCategoryOptions(allChildren, { mode: 'parent' })).toEqual([]);
    });

    it('returns [] for a missing/non-array categories value, same as the default mode', () => {
      expect(buildCategoryOptions(undefined, { mode: 'parent', excludeId: 'x' })).toEqual([]);
    });
  });
});
