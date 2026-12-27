/**
 * Раскладка полей формы товара по секциям (каталог-UX, спека D3) — чистый
 * модуль без React (CI-ловушка: юнит-тесты идут до установки фронтовых
 * зависимостей, см. lib/route.ts, шапка).
 *
 * Секции — по ИМЕНАМ известных ключей продуктовой схемы, но generic:
 * отсутствие ключа ничего не ломает (он просто не попадает в свою секцию),
 * любой неизвестный ключ уходит в «Прочее» — портал обязан переживать схему
 * любого сайта. `draft` скрыт всегда (им управляют кнопки «Сохранить
 * черновиком»/«Опубликовать», как и раньше).
 *
 * «Медиа» определяется НЕ именем, а форматом — те же две ветки, что рендерит
 * FieldInput (SchemaForm.tsx): `type:'string' + format:'image'` и
 * `type:'array' + items.format:'image'`. Формат сильнее имени: даже если
 * image-поле совпало бы с ключом другой секции, оно уходит в «Медиа» —
 * шаг A4 заменяет ровно этот блок на медиа-полосы (lib/media-lanes), и все
 * картиночные поля обязаны быть в нём.
 *
 * Порядок: в именованных секциях — канонический порядок из спеки D3;
 * в «Медиа» и «Прочее» — порядок ключей схемы. Тело (markdown body,
 * «Описание») сюда не входит — это не ключ frontmatter-схемы, ProductForm
 * рендерит его отдельно между «Цена и свойства» и «SEO».
 */
import type { JsonSchemaDef } from '../api';

export interface FormSections {
  /** «Основное»: title, category, shortDescription. */
  main: string[];
  /** «Медиа»: все image-поля схемы (см. `isMediaField`), порядок схемы. */
  media: string[];
  /** «Цена и свойства»: price, features, brands, specs, leadTime, isHit,
   *  isNew, priority. */
  props: string[];
  /** «SEO» (свёрнута): metaTitle, metaDescription. */
  seo: string[];
  /** «Прочее»: всё, что не попало выше; `draft` исключён всегда. */
  other: string[];
}

const MAIN_KEYS = ['title', 'category', 'shortDescription'] as const;
const PROPS_KEYS = [
  'price',
  'features',
  'brands',
  'specs',
  'leadTime',
  'isHit',
  'isNew',
  'priority',
] as const;
const SEO_KEYS = ['metaTitle', 'metaDescription'] as const;

/** Те же две image-ветки, что рендерит FieldInput (SchemaForm.tsx) и что
 *  собирает в полосы lib/media-lanes.ts — единственное определение «медиа». */
export function isMediaField(def: JsonSchemaDef): boolean {
  if (def.type === 'string' && def.format === 'image') return true;
  return def.type === 'array' && def.items?.format === 'image';
}

export function buildFormSections(
  properties: Record<string, JsonSchemaDef> | undefined,
): FormSections {
  const props = properties ?? {};
  const keys = Object.keys(props).filter((k) => k !== 'draft');

  const media = keys.filter((k) => isMediaField(props[k]));
  const mediaSet = new Set(media);
  const named = (canonical: readonly string[]): string[] =>
    canonical.filter((k) => k in props && k !== 'draft' && !mediaSet.has(k));

  const main = named(MAIN_KEYS);
  const propsSection = named(PROPS_KEYS);
  const seo = named(SEO_KEYS);
  const placed = new Set<string>([...media, ...main, ...propsSection, ...seo]);
  const other = keys.filter((k) => !placed.has(k));

  return { main, media, props: propsSection, seo, other };
}
