/**
 * Признаки entries-коллекции, выводимые из itemSchema: наличие категорий,
 * существование свойства.
 *
 * Признак «у коллекции есть категории» выводится из данных itemSchema,
 * потому что контракт content.schema.json version 1 расширять нельзя —
 * старые клиентские сайты не должны меняться.
 *
 * react-free модуль для CI-ловушки (юнит-тесты идут до установки
 * фронтовых зависимостей).
 */
import type { JsonSchemaDef } from '../api';

export function hasCategoriesRef(itemSchema: JsonSchemaDef | undefined): boolean {
  const props = itemSchema?.properties ?? {};
  return Object.values(props).some((d) => d?.format === 'ref:categories');
}

export function hasProperty(itemSchema: JsonSchemaDef | undefined, name: string): boolean {
  return (itemSchema?.properties ?? {})[name] !== undefined;
}

export function firstCollectionWithCategories(
  entries: Record<string, { itemSchema?: JsonSchemaDef }>,
): string | null {
  for (const [name, c] of Object.entries(entries)) {
    if (hasCategoriesRef(c.itemSchema)) return name;
  }
  return null;
}
