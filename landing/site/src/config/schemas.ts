/**
 * ============================================================================
 *  CONTENT SCHEMAS — the shape of every editable block on the site.
 * ----------------------------------------------------------------------------
 *  These schemas are the single source of truth in three directions:
 *
 *    1. Astro validates the JSON in `src/content/home/` against them at build
 *       time — a typo fails the build instead of shipping a broken page.
 *    2. Section components get their types from here (`z.infer`), so renaming
 *       a field surfaces as a type error, not as `undefined` in the markup.
 *    3. A CMS generates its edit forms from them. Keep field names and
 *       descriptions human-readable: a non-technical editor reads them.
 *
 *  Why the data lives in JSON and not in a .ts file: no CMS can write
 *  TypeScript. Decap, Tina, Directus and Storyblok all read and write
 *  JSON/YAML/Markdown. Content in .ts is editable by a developer only.
 * ============================================================================
 */

import { z } from 'astro/zod';

/**
 * ----------------------------------------------------------------------------
 *  LENGTH CAPS — defence in depth for the JSON-LD / markup sinks.
 * ----------------------------------------------------------------------------
 *  Every cap here becomes `maxLength` / `maxItems` in the generated
 *  `content.schema.json`, which the CMS portal compiles with Ajv and enforces
 *  on save. That does two things:
 *
 *    1. Bounds the blast radius of any injection attempt against a text sink
 *       (see `src/lib/json-ld.ts` and audit finding H-4): an exfiltration
 *       payload needs room, and a 200-character question has none.
 *    2. Stops layout-breaking content — a 50 kB "title" is a design bug the
 *       editor cannot see coming.
 *
 *  These are LIMITS, not targets: values are ~10× the longest real copy in
 *  `src/content/**` so no legitimate edit ever hits them. Escaping at the sink
 *  is the actual XSS control; this is the belt to its braces.
 * ----------------------------------------------------------------------------
 */
const MAX = {
  /** Slugs, IDs. */
  slug: 64,
  /** Badges, eyebrows, button text, menu and link labels, phone numbers. */
  label: 120,
  /** Headings, names, questions, dates, one-line address. */
  line: 200,
  /** Subtitles, card copy, list items. */
  sentence: 500,
  /** Body paragraphs, FAQ answers. */
  paragraph: 2000,
  /** An SVG `d` path (24×24) or a single emoji. */
  icon: 2000,
  /** An image registry key or a `/images/…` public path. */
  path: 300,
} as const;

/** `z.string().max(n).describe(d)` — spelled out so every field below reads
 *  as one line and no field can be added without picking a cap. */
const text = (max: number, description: string) => z.string().max(max).describe(description);

/**
 * `id` is a stable, human-meaningful slug — NOT a display value.
 * It survives reordering and renaming, so the CMS portal and the visual editor
 * can address one exact block: `features:speed:title` (the `data-cms` format —
 * see docs/CMS-BUILDING.md). Never renumber these; add new ones instead.
 */
const id = z.string().min(1).max(MAX.slug);

/** "Why us" / services grid. */
export const featureSchema = z.object({
  id,
  icon: text(MAX.icon, 'Иконка (SVG-путь 24×24 или один эмодзи)'),
  title: text(MAX.line, 'Заголовок преимущества'),
  description: text(MAX.sentence, 'Пояснение в одно-два предложения'),
});

export const faqItemSchema = z.object({
  id,
  question: text(MAX.line, 'Вопрос'),
  answer: text(MAX.paragraph, 'Ответ'),
});

/** First screen: the headline block every visitor sees before scrolling. */
export const heroSchema = z.object({
  badge: text(MAX.label, 'Надпись над заголовком (бейдж)'),
  title: text(MAX.line, 'Главный заголовок'),
  subtitle: text(MAX.sentence, 'Подзаголовок — одно-два предложения'),
  ctaPrimary: text(MAX.label, 'Текст главной кнопки'),
  ctaSecondary: text(MAX.label, 'Текст второй кнопки'),
  /** Строка под скриншотом продукта. Отдельное поле, а не переиспользованный
   *  бейдж: подпись стоит ПОД плитой и объясняет картинку, а бейдж по смыслу
   *  стоит НАД заголовком. Склеить их значило бы соврать в подписи формы
   *  портала, а `.describe()` — единственный источник этих подписей (§0.4). */
  caption: text(MAX.sentence, 'Подпись под скриншотом на первом экране'),
});

/**
 * Три факта в развороте про CMS-кабинет клиента. Отдельная коллекция, а не
 * поля синглтона: это список одинаковых по форме карточек, и их состав может
 * меняться независимо от заголовка блока.
 */
export const highlightSchema = z.object({
  id,
  title: text(MAX.line, 'Заголовок факта'),
  description: text(MAX.sentence, 'Пояснение в одно предложение'),
});

/**
 * Два пути установки: руками одной командой и руками AI-агента. `code` — не
 * проза, а исполняемая строка: её правка меняет то, что посетитель вставит в
 * терминал, поэтому лимит взят с запасом на многострочный промпт.
 */
export const installWaySchema = z.object({
  id,
  title: text(MAX.line, 'Заголовок способа'),
  description: text(MAX.sentence, 'Пояснение под заголовком'),
  codeLabel: text(MAX.label, 'Подпись над блоком кода'),
  code: text(MAX.paragraph, 'Команда или промпт целиком'),
});

/** Шесть фактов о защите — сетка справа от схемы слоёв. */
export const securityFactSchema = z.object({
  id,
  icon: text(MAX.icon, 'Иконка (SVG-путь 24×24)'),
  title: text(MAX.line, 'Что защищено'),
  description: text(MAX.sentence, 'Как именно'),
});

/**
 * Строка таблицы сравнения. Три колонки значений против одной строки-признака;
 * колонка `freim` выделена инверсией, поэтому её текст держим коротким.
 */
export const compareRowSchema = z.object({
  id,
  label: text(MAX.line, 'Признак сравнения'),
  hosted: text(MAX.line, 'Значение для Vercel и Netlify'),
  selfHosted: text(MAX.line, 'Значение для Coolify, Dokploy, CapRover'),
  freim: text(MAX.line, 'Значение для Freim Deploy'),
});

/** Причина, по которой платформа НЕ подойдёт. Честность вместо умолчания. */
export const limitSchema = z.object({
  id,
  title: text(MAX.line, 'Кому не подойдёт'),
  description: text(MAX.sentence, 'Почему именно'),
});

/**
 * Headings and intro copy of every home-page block. One singleton instead of
 * a field on each collection so the portal shows it as one «Тексты разделов»
 * screen and components without a collection (intro, cta) stay editable too.
 */
export const sectionTextsSchema = z.object({
  features: z
    .object({
      eyebrow: text(MAX.label, 'Надпись над заголовком'),
      title: text(MAX.line, 'Заголовок'),
      subtitle: text(MAX.sentence, 'Подзаголовок'),
    })
    .describe('Блок «Преимущества»'),
  intro: z
    .object({
      eyebrow: text(MAX.label, 'Надпись над заголовком'),
      title: text(MAX.line, 'Заголовок'),
      body: text(MAX.paragraph, 'Абзац текста'),
    })
    .describe('Блок «О нас»'),
  cta: z
    .object({
      title: text(MAX.line, 'Заголовок'),
      subtitle: text(MAX.sentence, 'Подзаголовок'),
    })
    .describe('Финальный призыв к действию'),
  faq: z
    .object({
      eyebrow: text(MAX.label, 'Надпись над заголовком'),
      title: text(MAX.line, 'Заголовок'),
    })
    .describe('Блок «Вопросы и ответы»'),
  stats: z
    .object({
      eyebrow: text(MAX.label, 'Надпись над заголовком'),
      title: text(MAX.line, 'Заголовок'),
    })
    .describe('Блок «Цифры»'),
  partners: z
    .object({
      title: text(MAX.line, 'Заголовок'),
    })
    .describe('Блок «Нам доверяют» (логотипы партнёров)'),
  cms: z
    .object({
      title: text(MAX.line, 'Заголовок'),
      body: text(MAX.paragraph, 'Абзац текста'),
    })
    .describe('Блок «Встроенная CMS для клиента»'),
  deploy: z
    .object({
      title: text(MAX.line, 'Заголовок'),
      body: text(MAX.paragraph, 'Абзац текста'),
    })
    .describe('Блок «Деплой»'),
  demo: z
    .object({
      title: text(MAX.line, 'Заголовок'),
      body: text(MAX.paragraph, 'Абзац текста'),
      note: text(MAX.sentence, 'Приписка под кнопкой'),
    })
    .describe('Блок «Живое демо»'),
  install: z
    .object({
      title: text(MAX.line, 'Заголовок'),
      body: text(MAX.paragraph, 'Абзац текста'),
    })
    .describe('Блок «Установка»'),
  security: z
    .object({
      title: text(MAX.line, 'Заголовок'),
      body: text(MAX.paragraph, 'Абзац текста'),
      /** Четыре слоя защиты снаружи внутрь — фиксированный набор, заданный
       *  архитектурой продукта, а не переставляемый список. */
      layers: z
        .object({
          server: text(MAX.line, 'Слой «Сервер» — что защищено'),
          panel: text(MAX.line, 'Слой «Панель» — что защищено'),
          secrets: text(MAX.line, 'Слой «Секреты» — что защищено'),
          site: text(MAX.line, 'Слой «Сайт клиента» — что защищено'),
        })
        .describe('Подписи слоёв на схеме защиты'),
    })
    .describe('Блок «Безопасность»'),
  compare: z
    .object({
      title: text(MAX.line, 'Заголовок'),
      body: text(MAX.paragraph, 'Абзац текста'),
      limitsTitle: text(MAX.line, 'Заголовок блока «Когда не нужен»'),
    })
    .describe('Блок «Сравнение с конкурентами»'),
});

/**
 * Шапка: подписи пунктов меню и текст главной кнопки. Телефона у платформы
 * нет, поэтому поля под него в схеме тоже нет. Hrefs stay structural in config/nav.ts — the CMS can relabel
 * a link, never move it. `menu` uses fixed named keys (not an array) because
 * пять пунктов шапки — фиксированный набор, заданный дизайном, not a
 * CMS-reorderable list — see docs/CMS-BUILDING.md "синглтон с фиксированными
 * полями vs массив".
 */
export const navigationSchema = z.object({
  ctaLabel: text(MAX.label, 'Текст кнопки «Оставить заявку» в шапке и мобильном меню'),
  menu: z
    .object({
      panel: text(MAX.label, 'Пункт меню «Панель»'),
      cms: text(MAX.label, 'Пункт меню «CMS для клиентов»'),
      deploy: text(MAX.label, 'Пункт меню «Деплой»'),
      install: text(MAX.label, 'Пункт меню «Установка»'),
      compare: text(MAX.label, 'Пункт меню «Сравнение»'),
    })
    .describe('Подписи пунктов главного меню (ссылки менять нельзя — только текст)'),
});

/** Footer link labels + legal line. Hrefs stay structural in config/nav.ts. */
export const footerSchema = z.object({
  columns: z.object({
    sections: z
      .object({
        title: text(MAX.label, 'Заголовок колонки «Разделы»'),
        links: z
          .object({
            panel: text(MAX.label, 'Текст ссылки «Панель» (футер)'),
            cms: text(MAX.label, 'Текст ссылки «CMS для клиентов» (футер)'),
            deploy: text(MAX.label, 'Текст ссылки «Деплой» (футер)'),
            compare: text(MAX.label, 'Текст ссылки «Сравнение» (футер)'),
            demo: text(MAX.label, 'Текст ссылки «Живое демо» (футер)'),
            docs: text(MAX.label, 'Текст ссылки «Документация» (футер)'),
          })
          .describe('Подписи ссылок колонки «Разделы»'),
      })
      .describe('Колонка «Разделы»'),
    legal: z
      .object({
        title: text(MAX.label, 'Заголовок колонки «Правовое»'),
        links: z
          .object({
            privacy: text(MAX.label, 'Текст ссылки «Политика конфиденциальности»'),
            terms: text(MAX.label, 'Текст ссылки «Пользовательское соглашение»'),
          })
          .describe('Подписи ссылок колонки «Правовое»'),
      })
      .describe('Колонка «Правовое»'),
  }),
  copyrightSuffix: text(MAX.sentence, 'Текст после «© {год} {юрлицо}» в нижней строке футера'),
});

/**
 * Юридические ФАКТЫ оператора — то, что печатается в правовых документах
 * (`/privacy-policy/`, `/terms/`) и что клиент обязан уметь поправить сам:
 * свои реквизиты меняются без участия разработчика.
 *
 * Отдельного «Согласия на обработку данных» на этом сайте нет: согласие —
 * это документ, на который ссылается галочка под формой, а форм на лендинге
 * не осталось. Появится форма — вернётся и документ вместе с датой редакции.
 *
 * НЕ ПУТАТЬ с `footerSchema.legal` — там подписи ссылок в подвале.
 *
 * ГРАНИЦА КОЛЛЕКЦИИ (сознательная, см. docs/platform/CONTENT.md). Сюда
 * попадают только факты, которые клиент ЗНАЕТ и МОЖЕТ ПРОВЕРИТЬ по своим
 * документам. В коде (`src/config/legal.ts`) остаются:
 *   • `operator.form` — «Индивидуальный предприниматель». Смена формы
 *     переписывает половину текста документов, это не правка поля;
 *   • `email` / `phone` / `phoneRaw` — из них строятся `mailto:`/`tel:`
 *     (правило CONTENT.md: значение, уходящее в машину, живёт в конфиге);
 *   • `actualAddress` — он уже редактируется как коллекция `address`,
 *     второй экземпляр разошёлся бы с футером;
 *   • `terms.*` — сроки ответа (10 рабочих дней) и уничтожения (30 дней)
 *     установлены 152-ФЗ, а не оператором; сроки хранения вплетены в прозу
 *     («{consentYears} (трёх) лет», `retentionDescription`) и при правке
 *     одного числа разъехались бы с текстом;
 *   • `processors.*` — описывают, что делает КОД (включён ли счётчик,
 *     подключена ли CRM). Клиент это не проверяет, а расхождение документа
 *     с реальностью — прямое нарушение, ради которого страницы и держали
 *     вне CMS.
 */
export const legalSchema = z.object({
  operator: z
    .object({
      fullName: text(MAX.line, 'ФИО предпринимателя полностью (как в ЕГРИП)'),
      inn: text(MAX.label, 'ИНН'),
      ogrnip: text(MAX.label, 'ОГРНИП'),
      registrationAddress: text(MAX.line, 'Адрес регистрации по ЕГРИП'),
    })
    .describe('Блок «Реквизиты оператора персональных данных»'),
  responsible: z
    .object({
      fullName: text(MAX.line, 'ФИО ответственного за обработку персональных данных'),
    })
    .describe('Блок «Ответственный за обработку данных» (статья 22.1 152-ФЗ)'),
  dates: z
    .object({
      privacy: text(MAX.line, 'Дата редакции Политики конфиденциальности (без «г.» на конце)'),
      terms: text(MAX.line, 'Дата редакции Пользовательского соглашения (без «г.» на конце)'),
    })
    .describe('Блок «Даты редакций документов»'),
  rkn: z
    .object({
      notificationNumber: z
        .string()
        .max(MAX.label)
        .describe('Номер уведомления в реестре операторов Роскомнадзора (пусто — строка не показывается)'),
      notificationDate: z
        .string()
        .max(MAX.line)
        .describe('Дата подачи уведомления в Роскомнадзор (пусто — строка не показывается)'),
    })
    .describe('Блок «Уведомление Роскомнадзора»'),
});

/**
 * Site-wide display address (footer, contacts page, map block). Deliberately
 * separate from `config/site.ts` SITE.address.* — those individual fields
 * (country/region/locality/street/postalCode) feed LocalBusiness JSON-LD and
 * must NOT be CMS-writable (a bad edit would corrupt structured data). This
 * `full` string is a display-only convenience, never read by lib/schema.ts.
 */
export const addressSchema = z.object({
  full: text(MAX.line, 'Полный адрес одной строкой (футер, карта, страница контактов)'),
});

/**
 * Поле-картинка, которое МОЖНО оставить пустым: пустая строка/отсутствие →
 * компонент рисует плейсхолдер (`.ph-slot`) или текстовую плашку.
 * `format: 'image'` — портал показывает загрузчик, значение — ключ реестра
 * `src/assets/**` или `/images/…`.
 */
const optionalImage = (description: string) =>
  z.string().max(MAX.path).optional().describe(description).meta({ format: 'image' });

/**
 * Цифры-факты («12 лет на рынке», «1200+ проектов»). `value` — строка, а не
 * число: клиент пишет «1200», компонент сам решает, анимировать ли счётчик
 * (CountUp только для целых чисел; «24/7» останется как есть).
 */
export const statSchema = z.object({
  id,
  value: text(MAX.label, 'Число (напр. 1200 — анимируется счётчиком; можно текстом, напр. 24/7)'),
  suffix: text(MAX.label, 'Знак после числа, напр. "+", "%", " лет" (необязательно)').optional(),
  label: text(MAX.sentence, 'Подпись под числом'),
});

/** Партнёры/клиенты для блока «Нам доверяют». `logo` пусто → плашка с именем. */
export const partnerSchema = z.object({
  id,
  name: text(MAX.line, 'Название компании'),
  logo: optionalImage('Логотип (необязательно; без файла — текстовая плашка с названием)'),
  href: text(MAX.path, 'Ссылка на сайт партнёра (необязательно)')
    .refine(
      (value) => value === '' || /^https?:\/\//i.test(value),
      'Ссылка должна начинаться с https:// или http://',
    )
    .optional(),
});

export type Feature = z.infer<typeof featureSchema>;
export type FaqItem = z.infer<typeof faqItemSchema>;
export type Hero = z.infer<typeof heroSchema>;
export type SectionTexts = z.infer<typeof sectionTextsSchema>;
export type Navigation = z.infer<typeof navigationSchema>;
export type FooterContent = z.infer<typeof footerSchema>;
export type AddressContent = z.infer<typeof addressSchema>;
export type LegalContent = z.infer<typeof legalSchema>;
export type Stat = z.infer<typeof statSchema>;
export type Partner = z.infer<typeof partnerSchema>;
