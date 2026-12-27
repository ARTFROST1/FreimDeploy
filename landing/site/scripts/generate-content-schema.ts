import { z } from 'astro/zod';
import {
  addressSchema,
  faqItemSchema,
  featureSchema,
  footerSchema,
  heroSchema,
  legalSchema,
  navigationSchema,
  partnerSchema,
  sectionTextsSchema,
  statSchema,
  highlightSchema,
  installWaySchema,
  securityFactSchema,
  compareRowSchema,
  limitSchema,
} from '../src/config/schemas';

interface CollectionConfig {
  name: string;
  /** Russian display name shown in the portal's collection list. */
  label: string;
  schema: z.ZodTypeAny;
  filePath: string;
  kind: 'array' | 'singleton';
  singletonKey?: string;
  /** `kind: 'array'` only — how many items the CMS may put in this
   *  collection. See MAX_ITEMS below. */
  maxItems?: number;
}

/**
 * Upper bound on the item count of each array collection — the collection-level
 * companion to the `maxLength` caps in `src/config/schemas.ts` (see the
 * "LENGTH CAPS" block there and audit finding H-4). Values are far above any
 * realistic page: they exist so a compromised or buggy CMS client cannot commit
 * a 100 000-item array that blows up the build, the JSON-LD payload and the
 * page weight at once.
 *
 * PORTAL COUPLING: the portal validates array collections item-by-item against
 * `itemSchema` (`client-portal/src/services/content-service.ts` →
 * `validateCollectionValue`), so `maxLength` inside `itemSchema` is enforced
 * today while this collection-level cap is contract-only until that function
 * also checks it. Per-item caps are the ones that bound injection payload size,
 * so the security-relevant half is live; this half is a build-health guard.
 */
const MAX_ITEMS: Record<string, number> = {
  features: 20,
  faq: 50,
  stats: 8,
  partners: 30,
  highlights: 6,
  install: 4,
  security: 12,
  compare: 20,
  limits: 8,
};

/**
 * Explicit allowlist of client-editable collections — mirrors
 * `src/content.config.ts`, but only the subset the CMS portal may write.
 * `blog` is intentionally absent (see docs/CONTENT.md "Блог" — open question).
 */
const COLLECTIONS: CollectionConfig[] = [
  {
    name: 'hero',
    label: 'Первый экран',
    schema: heroSchema,
    filePath: 'src/content/home/hero.json',
    kind: 'singleton',
    singletonKey: 'main',
  },
  {
    name: 'sections',
    label: 'Тексты разделов',
    schema: sectionTextsSchema,
    filePath: 'src/content/home/sections.json',
    kind: 'singleton',
    singletonKey: 'main',
  },
  {
    name: 'features',
    label: 'Преимущества',
    schema: featureSchema,
    filePath: 'src/content/home/features.json',
    kind: 'array',
  },
  {
    name: 'faq',
    label: 'Вопросы и ответы',
    schema: faqItemSchema,
    filePath: 'src/content/home/faq.json',
    kind: 'array',
  },
  {
    name: 'stats',
    label: 'Цифры (факты о компании)',
    schema: statSchema,
    filePath: 'src/content/home/stats.json',
    kind: 'array',
  },
  {
    name: 'partners',
    label: 'Партнёры («Нам доверяют»)',
    schema: partnerSchema,
    filePath: 'src/content/home/partners.json',
    kind: 'array',
  },
  {
    name: 'highlights',
    label: 'Факты о кабинете клиента',
    schema: highlightSchema,
    filePath: 'src/content/home/highlights.json',
    kind: 'array',
  },
  {
    name: 'install',
    label: 'Способы установки',
    schema: installWaySchema,
    filePath: 'src/content/home/install.json',
    kind: 'array',
  },
  {
    name: 'security',
    label: 'Факты о безопасности',
    schema: securityFactSchema,
    filePath: 'src/content/home/security.json',
    kind: 'array',
  },
  {
    name: 'compare',
    label: 'Таблица сравнения',
    schema: compareRowSchema,
    filePath: 'src/content/home/compare.json',
    kind: 'array',
  },
  {
    name: 'limits',
    label: 'Когда платформа не подойдёт',
    schema: limitSchema,
    filePath: 'src/content/home/limits.json',
    kind: 'array',
  },
  {
    name: 'navigation',
    label: 'Навигация (шапка сайта)',
    schema: navigationSchema,
    filePath: 'src/content/nav/navigation.json',
    kind: 'singleton',
    singletonKey: 'main',
  },
  {
    name: 'footer',
    label: 'Подвал сайта (футер)',
    schema: footerSchema,
    filePath: 'src/content/nav/footer.json',
    kind: 'singleton',
    singletonKey: 'main',
  },
  {
    name: 'address',
    label: 'Адрес',
    schema: addressSchema,
    filePath: 'src/content/nav/address.json',
    kind: 'singleton',
    singletonKey: 'main',
  },
  {
    name: 'legal',
    label: 'Реквизиты в правовых документах',
    schema: legalSchema,
    filePath: 'src/content/legal/legal.json',
    kind: 'singleton',
    singletonKey: 'main',
  },
];

/**
 * Куда CMS-портал коммитит загруженные клиентом картинки и какой префикс
 * получает значение поля в JSON.
 *
 * `src/assets/cms` (а не `public/`) — чтобы загрузки клиента проходили через
 * astro:assets: телефонное фото на 5 МБ превращается в webp с srcset, а не
 * отдаётся как есть. Значение поля — ключ реестра (`cms/<uuid>.png`), его
 * резолвит `src/lib/images/resolve.ts`.
 *
 * КРОСС-РЕПОЗИТОРНАЯ СВЯЗЬ: портал читает это поле из content.schema.json и,
 * если его нет (сайт на старой версии стартера), падает на прежние
 * `public/images/cms` + `/images/cms/`. Поэтому порядок выпуска сайта и
 * портала не важен — но и молча менять значения тут нельзя: смена `dir`
 * без переноса уже закоммиченных файлов оставит старые картинки не в реестре
 * (резолвер отдаст их как публичный URL — рабочий, но неоптимизированный).
 */
// Корень `src/assets`, а не `src/assets/cms` (урок Les-Mubles): пикер портала
// показывает содержимое ровно этой папки, и пока она была вложенной, фото
// товаров (`products/<cat>/<slug>/…`) в него не попадали — клиент не мог
// перенести кадр из слайдера в галерею. Уже загруженные файлы в
// `src/assets/cms/` продолжают резолвиться по прежним ключам `cms/…`.
// `valuePrefix` пуст: ключ реестра и так считается от `src/assets/`.
const UPLOADS = { dir: 'src/assets', valuePrefix: '' } as const;

export interface UploadsContract {
  dir: string;
  valuePrefix: string;
}

export interface CollectionContract {
  kind: 'array' | 'singleton';
  /** Russian display name for the portal UI. */
  label: string;
  filePath: string;
  singletonKey?: string;
  /** Present on `kind: 'array'` only — max number of items (see MAX_ITEMS). */
  maxItems?: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  itemSchema: Record<string, any>;
}

export interface ContentSchemaDocument {
  version: 1;
  uploads: UploadsContract;
  collections: Record<string, CollectionContract>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type JsonSchemaLike = Record<string, any>;

/**
 * `z.toJSONSchema()` puts a field in `required` whenever the Zod schema
 * doesn't accept `undefined` — but a field with `.default(...)` is exactly
 * the opposite of "the client must supply this": Zod substitutes the default
 * when it's absent, so JSON Schema marking it required is a false positive.
 * It bit real content: the demo products never set `gallery`/`brands`/
 * `isHit`/`isNew`/`priority`/`draft` explicitly (they rely on the schema
 * default), so ajv rejected every one of them as missing required fields.
 *
 * Strips every `required` entry whose own property schema carries a
 * `default` key — recursively, since a nested `object` sub-schema has its
 * own independent `required` array (e.g. a future `object`-typed field with
 * defaulted sub-fields). Mutates and returns `schema` in place; safe because
 * `z.toJSONSchema()` returns a fresh object per call, never a cached one.
 */
function stripDefaultedRequired(schema: JsonSchemaLike): JsonSchemaLike {
  if (!schema || typeof schema !== 'object') return schema;

  if (Array.isArray(schema.required) && schema.properties) {
    schema.required = schema.required.filter(
      (key: string) => schema.properties[key]?.default === undefined,
    );
    if (schema.required.length === 0) delete schema.required;
  }

  if (schema.properties) {
    for (const key of Object.keys(schema.properties)) {
      stripDefaultedRequired(schema.properties[key]);
    }
  }
  if (schema.items) stripDefaultedRequired(schema.items);

  return schema;
}

export function buildContentSchema(): ContentSchemaDocument {
  const collections: Record<string, CollectionContract> = {};

  for (const c of COLLECTIONS) {
    const maxItems = c.kind === 'array' ? (c.maxItems ?? MAX_ITEMS[c.name]) : undefined;
    collections[c.name] = {
      kind: c.kind,
      label: c.label,
      filePath: c.filePath,
      ...(c.singletonKey ? { singletonKey: c.singletonKey } : {}),
      ...(maxItems ? { maxItems } : {}),
      itemSchema: stripDefaultedRequired(z.toJSONSchema(c.schema)),
    };
  }

  return { version: 1, uploads: { ...UPLOADS }, collections };
}

import { writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

function isRunDirectly(): boolean {
  const invoked = process.argv[1];
  return Boolean(invoked && resolve(invoked) === fileURLToPath(import.meta.url));
}

if (isRunDirectly()) {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const outPath = resolve(rootDir, 'content.schema.json');
  writeFileSync(outPath, JSON.stringify(buildContentSchema(), null, 2) + '\n');
  console.log(`Wrote ${outPath}`);
}
