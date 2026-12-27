/**
 * Контент страницы в нужной локали — единственная точка, через которую
 * компоненты его получают.
 *
 * Русский приходит из коллекций (их правит CMS-портал), английский — из
 * словаря в коде (`src/i18n/content.en.ts`). Компоненты про это не знают:
 * формы данных одинаковые, потому что обе половины типизованы ОДНИМИ И ТЕМИ
 * ЖЕ zod-схемами из `src/config/schemas.ts`. Разойдутся — не соберётся.
 *
 * ПОРЯДОК СПИСКОВ. Для русского он берётся из файла (`inFileOrder`, см. её
 * доккоммент: `getCollection()` сортирует по алфавиту id, а не по файлу), для
 * английского — из массива как есть. Совпадение порядков стережёт
 * `src/i18n/__tests__/parity.test.ts`: на решётке возможностей и в таблице
 * сравнения порядок несёт смысл.
 */
import { getCollection, getEntry } from 'astro:content';
// zod берётся из 'astro/zod' — той же копии, что валидирует коллекции
// (src/config/schemas.ts). Пакет `zod` в node_modules другой версии, и
// `z.infer` из него не совпадает по типам со схемами Astro.
import type { z } from 'astro/zod';
import {
  compareRowSchema,
  faqItemSchema,
  featureSchema,
  footerSchema,
  heroSchema,
  highlightSchema,
  installWaySchema,
  limitSchema,
  navigationSchema,
  partnerSchema,
  sectionTextsSchema,
  securityFactSchema,
  statSchema,
} from '../config/schemas';
import { inFileOrder } from './collections';
import { DEFAULT_LOCALE, type Locale } from '../i18n';
import { EN } from '../i18n/content.en';

/** Одиночные записи (`*.json` с ключом `main`). */
export interface Singletons {
  hero: z.infer<typeof heroSchema>;
  sections: z.infer<typeof sectionTextsSchema>;
  navigation: z.infer<typeof navigationSchema>;
  footer: z.infer<typeof footerSchema>;
}

/** Коллекции-списки. */
export interface Lists {
  highlights: z.infer<typeof highlightSchema>[];
  features: z.infer<typeof featureSchema>[];
  stats: z.infer<typeof statSchema>[];
  faq: z.infer<typeof faqItemSchema>[];
  compare: z.infer<typeof compareRowSchema>[];
  limits: z.infer<typeof limitSchema>[];
  install: z.infer<typeof installWaySchema>[];
  security: z.infer<typeof securityFactSchema>[];
  partners: z.infer<typeof partnerSchema>[];
}

/** Форма английского словаря — та же, что у коллекций. */
export type LocalizedContent = Singletons & Lists;

export async function tEntry<K extends keyof Singletons>(
  locale: Locale,
  name: K,
): Promise<Singletons[K]> {
  if (locale !== DEFAULT_LOCALE) return EN[name];
  return (await getEntry(name, 'main'))!.data as Singletons[K];
}

export async function tList<K extends keyof Lists>(locale: Locale, name: K): Promise<Lists[K]> {
  if (locale !== DEFAULT_LOCALE) return EN[name];
  // `getCollection(name)` с обобщённым `K` даёт объединение всех коллекций —
  // TS не сужает его по значению переменной. Сужаем сами: порядок и данные
  // берёт `inFileOrder`, форму гарантирует zod-схема коллекции.
  const entries = (await getCollection(name)) as { id: string; data: Lists[K][number] }[];
  return inFileOrder(name, entries) as Lists[K];
}
