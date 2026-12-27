import { defineCollection } from 'astro:content';
import { file, glob } from 'astro/loaders';
import { docsSchema } from '@astrojs/starlight/schema';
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
} from './config/schemas';

/**
 * ---------------------------------------------------------------------------
 *  HOME-PAGE CONTENT — one collection per editable block.
 * ---------------------------------------------------------------------------
 *  Each maps 1:1 to a CMS collection, so an editor sees "Преимущества",
 *  "Цифры", "Вопросы" as separate screens rather than one blob.
 *
 *  ORDER IS FILE ORDER. `file()` keeps entries in the order they appear in the
 *  JSON array, so dragging a row in a CMS list widget rewrites the array and
 *  reorders the page. That is why there is no `order:` field to maintain.
 * ---------------------------------------------------------------------------
 */

const features = defineCollection({
  loader: file('src/content/home/features.json'),
  schema: featureSchema,
});

const faq = defineCollection({
  loader: file('src/content/home/faq.json'),
  schema: faqItemSchema,
});

/**
 * Singleton, so the file is an object keyed by id rather than an array:
 * `file()` accepts "an array of objects that contain unique `id` fields, or an
 * object with string keys". The only key here is `main`.
 */
const hero = defineCollection({
  loader: file('src/content/home/hero.json'),
  schema: heroSchema,
});

const sections = defineCollection({
  loader: file('src/content/home/sections.json'),
  schema: sectionTextsSchema,
});

/** <StatsSection /> — animated number facts. Array, ordered by file(). */
const stats = defineCollection({
  loader: file('src/content/home/stats.json'),
  schema: statSchema,
});

/** <LogosSection /> — partner/client logos («нам доверяют»). Array. */
const partners = defineCollection({
  loader: file('src/content/home/partners.json'),
  schema: partnerSchema,
});

/** Три факта в развороте про CMS-кабинет. Array. */
const highlights = defineCollection({
  loader: file('src/content/home/highlights.json'),
  schema: highlightSchema,
});

/** Два пути установки: команда и AI-агент. Array, порядок = порядок в файле. */
const install = defineCollection({
  loader: file('src/content/home/install.json'),
  schema: installWaySchema,
});

/** Шесть фактов о защите. Array. */
const security = defineCollection({
  loader: file('src/content/home/security.json'),
  schema: securityFactSchema,
});

/** Строки таблицы сравнения. Array, порядок = порядок строк в таблице. */
const compare = defineCollection({
  loader: file('src/content/home/compare.json'),
  schema: compareRowSchema,
});

/** «Когда Freim Deploy вам не нужен». Array. */
const limits = defineCollection({
  loader: file('src/content/home/limits.json'),
  schema: limitSchema,
});

/**
 * ---------------------------------------------------------------------------
 *  SITE CHROME + LEGAL — content that isn't home-page-specific.
 * ---------------------------------------------------------------------------
 *  `navigation`/`footer`/`address` live in src/content/nav/ (header, footer,
 *  and the site-wide display address are edited together as "site chrome").
 * ---------------------------------------------------------------------------
 */
const navigation = defineCollection({
  loader: file('src/content/nav/navigation.json'),
  schema: navigationSchema,
});

const footer = defineCollection({
  loader: file('src/content/nav/footer.json'),
  schema: footerSchema,
});

const address = defineCollection({
  loader: file('src/content/nav/address.json'),
  schema: addressSchema,
});

/** Юридические факты оператора (реквизиты, ФИО ответственного, даты редакций,
 *  уведомление РКН) — их печатают три правовых документа, и правит их клиент
 *  в портале. Что сюда НЕ попало и почему — доккоммент `legalSchema`. */
const legal = defineCollection({
  loader: file('src/content/legal/legal.json'),
  schema: legalSchema,
});

// Read the GitHub reference directly so each guide has one Markdown source.
const docs = defineCollection({
  loader: glob({
    base: '../../docs',
    pattern: ['*.md', '!README.ru.md'],
    generateId: ({ entry }) => {
      if (entry === 'README.md') return 'en/docs';
      return `en/docs/${entry.replace(/\.md$/, '')}`;
    },
  }),
  schema: docsSchema(),
});

export const collections = {
  docs,
  features,
  faq,
  hero,
  sections,
  stats,
  partners,
  highlights,
  install,
  security,
  compare,
  limits,
  navigation,
  footer,
  address,
  legal,
};
