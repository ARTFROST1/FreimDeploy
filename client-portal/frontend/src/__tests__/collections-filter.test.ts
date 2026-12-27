import { describe, it, expect } from 'vitest';
import { isFormCollection } from '../lib/collections';

describe('isFormCollection', () => {
  it('accepts the two kinds Editor.tsx knows how to render as a form', () => {
    expect(isFormCollection('array')).toBe(true);
    expect(isFormCollection('singleton')).toBe(true);
  });

  it('rejects entries collections and any unknown future kind', () => {
    expect(isFormCollection('entries')).toBe(false);
    expect(isFormCollection('futureKindNotShippedYet')).toBe(false);
    expect(isFormCollection('')).toBe(false);
  });
});

// Drift guard (same idea as message-contract.test.ts): asserts Editor.tsx's
// sidebar actually filters `schema.collections` through `isFormCollection`
// before rendering, rather than the predicate existing but going unused —
// reads the source file itself so a future edit that inlines the check back
// out, or swaps in a different (unfiltered) render, fails this test instead
// of silently regressing the sidebar to show `entries` collections again.
describe('Editor sidebar uses isFormCollection', () => {
  it('imports and calls the predicate when rendering schema.collections', async () => {
    const src = await import('node:fs').then((fs) =>
      fs.readFileSync(new URL('../Editor.tsx', import.meta.url), 'utf8'),
    );
    expect(src).toMatch(
      /import\s*\{[^}]*isFormCollection[^}]*\}\s*from\s*['"]\.\/lib\/collections['"]/,
    );
    expect(src).toContain('isFormCollection(c.kind)');
  });
});
