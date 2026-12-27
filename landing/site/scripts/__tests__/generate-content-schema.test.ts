import { describe, it, expect } from 'vitest';
import { buildContentSchema } from '../generate-content-schema';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

describe('buildContentSchema', () => {
  it('includes exactly the client-editable collections', () => {
    const doc = buildContentSchema();
    expect(Object.keys(doc.collections).sort()).toEqual(
      [
        'address',
        'faq',
        'features',
        'footer',
        'hero',
        'legal',
        'navigation',
        'sections',
        'stats',
        'partners',
        'highlights',
        'install',
        'security',
        'compare',
        'limits',
      ].sort(),
    );
  });

  it('converts each field to JSON Schema with its Russian description', () => {
    const doc = buildContentSchema();
    const features = doc.collections['features']!;
    expect(features.kind).toBe('array');
    expect(features.filePath).toBe('src/content/home/features.json');
    expect(features.itemSchema.properties.title).toMatchObject({
      type: 'string',
      description: 'Заголовок преимущества',
    });
  });

  it('marks hero as a singleton with its object key', () => {
    const doc = buildContentSchema();
    const hero = doc.collections['hero']!;
    expect(hero.kind).toBe('singleton');
    expect(hero.singletonKey).toBe('main');
  });

  it('caps every string field and every array collection (audit H-4 defence in depth)', () => {
    const doc = buildContentSchema();

    const walk = (node: Record<string, any> | undefined, path: string, uncapped: string[]): void => {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'string' && typeof node.maxLength !== 'number') uncapped.push(path);
      for (const [key, child] of Object.entries(node.properties ?? {})) {
        walk(child as Record<string, any>, `${path}/${key}`, uncapped);
      }
      if (node.items) walk(node.items as Record<string, any>, `${path}/*`, uncapped);
      for (const branch of (node.anyOf ?? node.oneOf ?? []) as Record<string, any>[]) {
        walk(branch, path, uncapped);
      }
    };

    for (const [name, contract] of Object.entries(doc.collections)) {
      if (contract.kind === 'array') {
        expect(contract.maxItems, `${name} needs a maxItems in MAX_ITEMS`).toBeGreaterThan(0);
      }

      const uncapped: string[] = [];
      walk(contract.itemSchema, name, uncapped);

      expect(uncapped, 'string fields without maxLength').toEqual([]);
    }
  });

  it('объявляет папку и префикс для загрузок портала', () => {
    const doc = buildContentSchema();
    // Корень src/assets: пикер портала должен видеть все картинки сайта, не
    // только загрузки CMS (урок Les-Mubles, спека 2026-08-11).
    expect(doc.uploads).toEqual({ dir: 'src/assets', valuePrefix: '' });
  });

  it('matches the committed content.schema.json (run `npm run generate:content-schema` if this fails)', () => {
    const committedPath = resolve(import.meta.dirname, '../../content.schema.json');
    const committed = JSON.parse(readFileSync(committedPath, 'utf-8'));
    expect(buildContentSchema()).toEqual(committed);
  });
});
