import { describe, expect, it } from 'vitest';
import {
  firstCollectionWithCategories,
  hasCategoriesRef,
  hasProperty,
} from '../lib/collection-caps';

const products = {
  properties: { title: { type: 'string' }, category: { type: 'string', format: 'ref:categories' } },
} as any;
const blog = {
  properties: { title: { type: 'string' }, date: { type: 'string', format: 'date' } },
} as any;

describe('collection-caps', () => {
  it('hasCategoriesRef: по format ref:categories, не по имени поля', () => {
    expect(hasCategoriesRef(products)).toBe(true);
    expect(hasCategoriesRef(blog)).toBe(false);
    expect(hasCategoriesRef(undefined)).toBe(false);
  });
  it('hasProperty', () => {
    expect(hasProperty(products, 'category')).toBe(true);
    expect(hasProperty(blog, 'isHit')).toBe(false);
  });
  it('firstCollectionWithCategories: первая С категориями, не первая вообще', () => {
    expect(
      firstCollectionWithCategories({
        blog: { itemSchema: blog },
        products: { itemSchema: products },
      }),
    ).toBe('products');
    expect(firstCollectionWithCategories({ blog: { itemSchema: blog } })).toBeNull();
  });
});
