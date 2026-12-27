/**
 * Витринный режим портала (VITE_DEMO=1) — статические данные.
 *
 * Форма схемы 1:1 повторяет реальный `content.schema.json` astro-starter-сайтов
 * (те же имена коллекций для singleton/array, тот же `entries.*` контракт) —
 * чтобы SchemaForm/ProductForm/MediaLanes рендерили ТЕ ЖЕ ветки, что и на
 * живом сайте (image/ref:categories/enum/maxItems), без единой
 * демо-специфичной ветки в этих компонентах. Только данные (title/price/…)
 * вымышленные.
 *
 * Бренд демо — вымышленная студия дизайна интерьеров «Северная студия»
 * (проект `studio-site`, домен `studio.freimdeploy.dev` — см. соответствующий
 * демо-проект панели владельца). Реального клиента с таким названием нет.
 *
 * Ключи схемы товарной записи (`price`/`features`/`brands`/`isHit`/…)
 * намеренно совпадают с именами, которые понимают `lib/form-sections.ts`
 * («Цена и свойства»: price/features/brands/specs/leadTime/isHit/isNew/
 * priority) и `lib/filter-entries.ts` (поиск по `brands`) — это НЕ демо-
 * условность, а реальный контракт этих модулей; переименовывать эти ключи
 * под «интерьерную» лексику (напр. `brands` → `materials`) значит сломать
 * секцию формы и поиск по бренду/материалу. Вместо этого в `brands` кладём
 * материалы/поставщиков («Дуб», «Латунь»), а `specs`/`leadTime` — площадь и
 * срок реализации проекта (те же признанные ключи, других названий для них
 * форма не ждёт).
 *
 * Модуль ЧИСТО декларативный: экспортирует схему + типы сидовых данных.
 * Мутируемое состояние (черновики/публикации/загрузки) живёт в install.ts —
 * там же роутинг фейкового fetch.
 */
import type { SchemaDoc, JsonSchemaDef, MeInfo, SitePages, EntriesListContract } from '../api';

/** Порт dev-сервера, на котором крутится сам портал — читается из
 *  `window.location`, чтобы демо работало на любом порту, не только 5174. */
function demoSiteOrigin(): string {
  const { protocol, port } = window.location;
  // Другой ХОСТ (127.0.0.1), тот же порт: iframe живого сайта обязан быть
  // ДРУГИМ origin'ом, чем сам портал (Editor.tsx's `safeOrigin` отказывается
  // рендерить iframe, если origin совпадает с window.location.origin — это
  // настоящая защита от самовложения, а не демо-заглушка). vite dev-сервер
  // слушает localhost, который резолвится в 127.0.0.1 — тот же сервер
  // отвечает на оба хоста, но браузер считает их разными origin'ами. dev/
  // demo-site-server.ts различает их по заголовку Host и отдаёт вместо SPA
  // фейковый сайт-заглушку (см. его шапку).
  return `${protocol}//127.0.0.1${port ? `:${port}` : ''}`;
}

/** Путь до сгенерированной инлайн-SVG «фотографии» — отдаётся dev-миддлваром
 *  (dev/demo-site-server.ts), без единого внешнего сетевого запроса. Палитра,
 *  композиция и подпись детерминированы от `name` (dev/demo-site-server.ts
 *  прячет в SVG человекочитаемую версию `name`) — сознательно БЕЗ
 *  query-строки: у MediaLanes.tsx `laneCount` берёт «имя файла» как
 *  `value.split('/').pop()` для подписи одиночной полосы, и `?label=…` в
 *  значении поля превращало её в нечитаемую URL-кодированную кашу. Не
 *  буквальный `data:` URI: `resolvePreview` (image-preview.ts) умеет показать
 *  `data:`/`blob:` только из `fd-upload://` кэша (файл, реально выбранный в
 *  ЭТОЙ сессии) — для «уже существующих» полей у него ровно два рабочих
 *  пути, сайт-абсолютный `/…` и полный `https://…`; путь — тот, что не
 *  требует держать в кэше сотню файлов заранее. */
export function demoImage(name: string): string {
  return `/images/demo/${name}.svg`;
}

export const DEMO_EMAIL = 'client@freimdeploy.dev';

export function demoMe(): MeInfo {
  return { email: DEMO_EMAIL, siteUrl: demoSiteOrigin() };
}

// ── Схема коллекций (singleton/array) ──────────────────────────────────────

const heroSchema: JsonSchemaDef = {
  type: 'object',
  properties: {
    badge: { type: 'string', description: 'Надпись над заголовком (бейдж)' },
    title: { type: 'string', description: 'Главный заголовок' },
    subtitle: { type: 'string', description: 'Подзаголовок — одно-два предложения' },
    ctaPrimary: { type: 'string', description: 'Текст главной кнопки' },
    ctaSecondary: { type: 'string', description: 'Текст второй кнопки' },
  },
  required: ['badge', 'title', 'subtitle', 'ctaPrimary', 'ctaSecondary'],
};

const eyebrowTitleSubtitle = (subtitleLabel: string, subtitleDesc: string): JsonSchemaDef => ({
  type: 'object',
  properties: {
    eyebrow: { type: 'string', description: 'Надпись над заголовком' },
    title: { type: 'string', description: 'Заголовок' },
    [subtitleLabel]: { type: 'string', description: subtitleDesc },
  },
  required: ['eyebrow', 'title', subtitleLabel],
});

const eyebrowTitleOnly: JsonSchemaDef = {
  type: 'object',
  properties: {
    eyebrow: { type: 'string', description: 'Надпись над заголовком' },
    title: { type: 'string', description: 'Заголовок' },
  },
  required: ['eyebrow', 'title'],
};

const sectionsSchema: JsonSchemaDef = {
  type: 'object',
  properties: {
    features: {
      ...eyebrowTitleSubtitle('subtitle', 'Подзаголовок'),
      description: 'Блок «Преимущества»',
    },
    intro: { ...eyebrowTitleSubtitle('body', 'Абзац текста'), description: 'Блок «О студии»' },
    gallery: { ...eyebrowTitleOnly, description: 'Блок «Портфолио» (превью на главной)' },
    reviews: { ...eyebrowTitleOnly, description: 'Блок «Отзывы»' },
    pricing: {
      ...eyebrowTitleSubtitle('subtitle', 'Подзаголовок'),
      description: 'Блок «Услуги»',
    },
    map: { ...eyebrowTitleOnly, description: 'Блок «Студия и адрес»' },
    cta: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Заголовок' },
        subtitle: { type: 'string', description: 'Подзаголовок' },
      },
      required: ['title', 'subtitle'],
      description: 'Финальный призыв к действию',
    },
    faq: { ...eyebrowTitleOnly, description: 'Блок «Вопросы и ответы»' },
  },
  required: ['features', 'intro', 'gallery', 'reviews', 'pricing', 'map', 'cta', 'faq'],
};

const featuresItemSchema: JsonSchemaDef = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    icon: { type: 'string', description: 'Иконка (эмодзи или SVG-путь 24×24)' },
    title: { type: 'string', description: 'Заголовок преимущества' },
    description: { type: 'string', description: 'Пояснение в одно-два предложения' },
  },
  required: ['id', 'icon', 'title', 'description'],
};

const reviewsItemSchema: JsonSchemaDef = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    author: { type: 'string', description: 'Имя автора отзыва' },
    rating: { type: 'integer', description: 'Оценка 1–5; звёзды обновятся после публикации' },
    date: { type: 'string', description: 'Дата отзыва (ГГГГ-ММ-ДД)' },
    text: { type: 'string', description: 'Текст отзыва' },
  },
  required: ['id', 'author', 'rating', 'date', 'text'],
};

const pricingItemSchema: JsonSchemaDef = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    name: { type: 'string', description: 'Название услуги' },
    price: { type: 'string', description: 'Цена (можно текстом, напр. «от 1 500 ₽ за м²»)' },
    period: { type: 'string', description: 'Единица оплаты, напр. «за м²»' },
    featured: { type: 'boolean', description: 'Выделить как рекомендуемую услугу' },
    features: {
      type: 'array',
      items: { type: 'string' },
      description: 'Что входит',
      maxItems: 30,
    },
    cta: {
      type: 'object',
      properties: {
        label: { type: 'string', description: 'Текст кнопки' },
        href: { type: 'string', description: 'Ссылка кнопки' },
      },
      required: ['label', 'href'],
      description: 'Кнопка призыва к действию',
    },
  },
  required: ['id', 'name', 'price', 'features', 'cta'],
};

const faqItemSchema: JsonSchemaDef = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    question: { type: 'string', description: 'Вопрос' },
    answer: { type: 'string', description: 'Ответ' },
  },
  required: ['id', 'question', 'answer'],
};

const ratingSchema: JsonSchemaDef = {
  type: 'object',
  properties: {
    value: { type: 'number', description: 'Средняя оценка (0–5)' },
    count: { type: 'integer', description: 'Количество отзывов (0 скрывает блок рейтинга)' },
  },
  required: ['value', 'count'],
};

const showcaseItemSchema: JsonSchemaDef = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    title: { type: 'string', description: 'Заголовок этапа' },
    description: { type: 'string', description: 'Текст этапа' },
    image: {
      type: 'string',
      format: 'image',
      description: 'Иллюстрация этапа (загрузите файл; можно указать /images/… из public)',
    },
  },
  required: ['id', 'title', 'description', 'image'],
};

const teamItemSchema: JsonSchemaDef = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    name: { type: 'string', description: 'Имя и фамилия' },
    role: { type: 'string', description: 'Должность в студии' },
    photo: { type: 'string', format: 'image', description: 'Фотография' },
    bio: { type: 'string', description: 'Короткая справка — одно-два предложения' },
  },
  required: ['id', 'name', 'role', 'photo'],
};

const navigationSchema: JsonSchemaDef = {
  type: 'object',
  properties: {
    phone: { type: 'string', description: 'Номер телефона для отображения' },
    ctaLabel: { type: 'string', description: 'Текст кнопки «Оставить заявку» в шапке' },
    menu: {
      type: 'object',
      properties: {
        about: { type: 'string', description: 'Пункт меню «О студии»' },
        services: { type: 'string', description: 'Пункт меню «Услуги»' },
        gallery: { type: 'string', description: 'Пункт меню «Как мы работаем»' },
        catalog: { type: 'string', description: 'Пункт меню «Портфолио»' },
        blog: { type: 'string', description: 'Пункт меню «Блог»' },
        contacts: { type: 'string', description: 'Пункт меню «Контакты»' },
      },
      required: ['about', 'services', 'gallery', 'catalog', 'blog', 'contacts'],
      description: 'Подписи пунктов главного меню',
    },
  },
  required: ['phone', 'ctaLabel', 'menu'],
};

const footerSchema: JsonSchemaDef = {
  type: 'object',
  properties: {
    columns: {
      type: 'object',
      properties: {
        sections: {
          type: 'object',
          properties: {
            title: { type: 'string', description: 'Заголовок колонки «Разделы»' },
            links: {
              type: 'object',
              properties: {
                home: { type: 'string', description: 'Текст ссылки «Главная»' },
                about: { type: 'string', description: 'Текст ссылки «О студии»' },
                gallery: { type: 'string', description: 'Текст ссылки «Как мы работаем»' },
                blog: { type: 'string', description: 'Текст ссылки «Блог»' },
                contacts: { type: 'string', description: 'Текст ссылки «Контакты»' },
              },
              required: ['home', 'about', 'gallery', 'blog', 'contacts'],
              description: 'Подписи ссылок колонки «Разделы»',
            },
          },
          required: ['title', 'links'],
          description: 'Колонка «Разделы»',
        },
        legal: {
          type: 'object',
          properties: {
            title: { type: 'string', description: 'Заголовок колонки «Правовое»' },
            links: {
              type: 'object',
              properties: {
                privacy: {
                  type: 'string',
                  description: 'Текст ссылки «Политика конфиденциальности»',
                },
                consent: {
                  type: 'string',
                  description: 'Текст ссылки «Согласие на обработку данных»',
                },
                terms: {
                  type: 'string',
                  description: 'Текст ссылки «Пользовательское соглашение»',
                },
              },
              required: ['privacy', 'consent', 'terms'],
              description: 'Подписи ссылок колонки «Правовое»',
            },
          },
          required: ['title', 'links'],
          description: 'Колонка «Правовое»',
        },
      },
      required: ['sections', 'legal'],
    },
    copyrightSuffix: { type: 'string', description: 'Текст после «© {год} {юрлицо}»' },
  },
  required: ['columns', 'copyrightSuffix'],
};

const addressSchema: JsonSchemaDef = {
  type: 'object',
  properties: {
    full: { type: 'string', description: 'Полный адрес одной строкой' },
  },
  required: ['full'],
};

const headingSchema: JsonSchemaDef = {
  type: 'object',
  properties: {
    title: { type: 'string', description: 'Заголовок H1' },
    subtitle: { type: 'string', description: 'Вводный абзац под заголовком' },
  },
  required: ['title', 'subtitle'],
};

const pagesSchema: JsonSchemaDef = {
  type: 'object',
  properties: {
    about: {
      type: 'object',
      properties: {
        heading: headingSchema,
        intro: {
          ...eyebrowTitleSubtitle('body', 'Текст истории студии'),
          description: 'Блок истории студии',
        },
        values: {
          ...eyebrowTitleSubtitle('subtitle', 'Подзаголовок блока ценностей'),
          description: 'Блок ценностей',
        },
      },
      required: ['heading', 'intro', 'values'],
      description: 'Страница «О студии»',
    },
    contacts: {
      type: 'object',
      properties: { heading: headingSchema },
      required: ['heading'],
      description: 'Страница «Контакты»',
    },
    gallery: {
      type: 'object',
      properties: { heading: headingSchema },
      required: ['heading'],
      description: 'Страница «Как мы работаем»',
    },
  },
  required: ['about', 'contacts', 'gallery'],
};

const categoriesItemSchema: JsonSchemaDef = {
  type: 'object',
  properties: {
    id: { type: 'string', description: 'Идентификатор (латиница, без пробелов; менять нельзя)' },
    name: { type: 'string', description: 'Название раздела' },
    description: { type: 'string', description: 'Короткое описание для карточки' },
    image: { type: 'string', format: 'image', description: 'Картинка раздела' },
    parent: {
      type: 'string',
      format: 'ref:categories',
      description: 'Родительский раздел (пусто = верхний уровень)',
    },
    priority: { type: 'number', description: 'Порядок (больше — выше)' },
  },
  required: ['id', 'name'],
};

export const projectItemSchema: JsonSchemaDef = {
  type: 'object',
  properties: {
    title: { type: 'string', description: 'Название проекта' },
    category: {
      type: 'string',
      format: 'ref:categories',
      description: 'Тип объекта (лист дерева)',
    },
    shortDescription: { type: 'string', description: 'Краткое описание для карточки' },
    image: { type: 'string', format: 'image', description: 'Обложка' },
    slider: {
      type: 'array',
      items: { type: 'string', format: 'image' },
      description: 'Слайдер: фото проекта (верх карточки)',
      maxItems: 8,
    },
    gallery: {
      type: 'array',
      items: { type: 'string', format: 'image' },
      description: 'Галерея: остальные фото (нижняя секция карточки)',
      maxItems: 12,
    },
    price: {
      type: 'string',
      description: 'Бюджет проекта (свободный формат, напр. «от 1 500 000 ₽»)',
    },
    specs: { type: 'string', description: 'Площадь объекта (напр. «68 м², 3 комнаты»)' },
    leadTime: { type: 'string', description: 'Срок реализации (напр. «3 месяца»)' },
    features: {
      type: 'array',
      items: { type: 'string' },
      description: 'Особенности проекта (по строке)',
      maxItems: 12,
    },
    brands: {
      type: 'array',
      items: { type: 'string' },
      description: 'Материалы и поставщики',
      maxItems: 8,
    },
    isHit: { type: 'boolean', description: 'Пометить как «Проект месяца»' },
    isNew: { type: 'boolean', description: 'Пометить как «Новый проект»' },
    priority: { type: 'number', description: 'Порядок в сетке (больше — выше)' },
    draft: { type: 'boolean', description: 'Черновик (не показывать на сайте)' },
    metaTitle: { type: 'string', description: 'SEO-заголовок (title)' },
    metaDescription: { type: 'string', description: 'SEO-описание (description)' },
  },
  required: ['title', 'category', 'shortDescription', 'image'],
};

export function demoSchema(): SchemaDoc {
  return {
    version: 1,
    collections: {
      hero: {
        kind: 'singleton',
        label: 'Первый экран',
        filePath: 'src/content/home/hero.json',
        singletonKey: 'main',
        itemSchema: heroSchema,
      },
      sections: {
        kind: 'singleton',
        label: 'Тексты разделов',
        filePath: 'src/content/home/sections.json',
        singletonKey: 'main',
        itemSchema: sectionsSchema,
      },
      features: {
        kind: 'array',
        label: 'Преимущества',
        filePath: 'src/content/home/features.json',
        itemSchema: featuresItemSchema,
      },
      reviews: {
        kind: 'array',
        label: 'Отзывы',
        filePath: 'src/content/home/reviews.json',
        itemSchema: reviewsItemSchema,
      },
      services: {
        kind: 'array',
        label: 'Услуги',
        filePath: 'src/content/home/services.json',
        itemSchema: pricingItemSchema,
      },
      faq: {
        kind: 'array',
        label: 'Вопросы и ответы',
        filePath: 'src/content/home/faq.json',
        itemSchema: faqItemSchema,
      },
      rating: {
        kind: 'singleton',
        label: 'Рейтинг',
        filePath: 'src/content/home/rating.json',
        singletonKey: 'aggregate',
        itemSchema: ratingSchema,
      },
      showcase: {
        kind: 'array',
        label: 'Этапы работы (блок на главной)',
        filePath: 'src/content/home/showcase.json',
        itemSchema: showcaseItemSchema,
      },
      team: {
        kind: 'array',
        label: 'Команда',
        filePath: 'src/content/home/team.json',
        itemSchema: teamItemSchema,
      },
      navigation: {
        kind: 'singleton',
        label: 'Навигация (шапка сайта)',
        filePath: 'src/content/nav/navigation.json',
        singletonKey: 'main',
        itemSchema: navigationSchema,
      },
      footer: {
        kind: 'singleton',
        label: 'Подвал сайта (футер)',
        filePath: 'src/content/nav/footer.json',
        singletonKey: 'main',
        itemSchema: footerSchema,
      },
      address: {
        kind: 'singleton',
        label: 'Адрес',
        filePath: 'src/content/nav/address.json',
        singletonKey: 'main',
        itemSchema: addressSchema,
      },
      pages: {
        kind: 'singleton',
        label: 'Тексты страниц (о студии / контакты / как мы работаем)',
        filePath: 'src/content/pages/pages.json',
        singletonKey: 'main',
        itemSchema: pagesSchema,
      },
      categories: {
        kind: 'array',
        label: 'Разделы портфолио',
        filePath: 'src/content/catalog/categories.json',
        itemSchema: categoriesItemSchema,
      },
    },
    entries: {
      projects: {
        label: 'Портфолио работ',
        dir: 'src/content/projects',
        ext: '.md',
        routeBase: '/portfolio',
        body: {
          enabled: true,
          format: 'markdown',
          label: 'Подробное описание проекта (необязательно)',
        },
        itemSchema: projectItemSchema,
      },
    },
  };
}

// ── Сидовые данные ──────────────────────────────────────────────────────────

export function demoHero(): Record<string, unknown> {
  return {
    badge: 'Дизайн интерьеров с 2015 года',
    title: 'Интерьеры, в которых хочется жить',
    subtitle:
      'Продумываем планировку, свет и материалы — и сопровождаем ремонт от эскиза до расстановки мебели.',
    ctaPrimary: 'Смотреть портфолио',
    ctaSecondary: 'Обсудить проект',
  };
}

export function demoSections(): Record<string, unknown> {
  return {
    features: {
      eyebrow: 'Почему мы',
      title: 'Дизайн без компромиссов',
      subtitle: 'Работаем с одним архитектором на проект — от концепции до финальной приёмки.',
    },
    intro: {
      eyebrow: 'О студии',
      title: 'Команда архитекторов и дизайнеров интерьера',
      body: 'Северная студия начиналась как мастерская на двоих в 2015 году. Сегодня в команде десять архитекторов, дизайнеров и визуализаторов — вместе мы реализовали больше 120 проектов квартир, домов и коммерческих пространств.',
    },
    gallery: { eyebrow: 'Портфолио', title: 'Реализованные проекты' },
    reviews: { eyebrow: 'Отзывы', title: 'Что говорят клиенты' },
    pricing: {
      eyebrow: 'Услуги',
      title: 'Что входит в работу',
      subtitle: 'От эскиза до авторского надзора на площадке.',
    },
    map: { eyebrow: 'Студия', title: 'Приезжайте на консультацию' },
    cta: {
      title: 'Готовы обсудить свой проект?',
      subtitle: 'Оставьте заявку — согласуем время встречи и обсудим бюджет и сроки.',
    },
    faq: { eyebrow: 'Вопросы', title: 'Отвечаем на частые вопросы' },
  };
}

export function demoFeatures(): Record<string, unknown>[] {
  return [
    {
      id: 'features-1',
      icon: '📐',
      title: 'Индивидуальный проект',
      description: 'Планировку и стиль подбираем под ваш образ жизни, а не по готовым шаблонам.',
    },
    {
      id: 'features-2',
      icon: '🎨',
      title: '3D-визуализация',
      description: 'Показываем каждую комнату в реалистичной визуализации до начала ремонта.',
    },
    {
      id: 'features-3',
      icon: '🧰',
      title: 'Авторский надзор',
      description: 'Архитектор выезжает на площадку и следит за соответствием проекту.',
    },
    {
      id: 'features-4',
      icon: '🛋️',
      title: 'Подбор мебели и декора',
      description: 'Формируем смету и закупаем мебель, свет и текстиль под ключ.',
    },
  ];
}

export function demoReviews(): Record<string, unknown>[] {
  return [
    {
      id: 'reviews-1',
      author: 'Марина К.',
      rating: 5,
      date: '2026-06-10',
      text: 'Заказывали дизайн-проект трёхкомнатной квартиры — архитектор учла все наши пожелания, визуализация совпала с реальностью один в один.',
    },
    {
      id: 'reviews-2',
      author: 'Игорь С.',
      rating: 5,
      date: '2026-05-22',
      text: 'Ребята сопровождали ремонт полностью — от закупки материалов до расстановки мебели. Сроки не сорвали ни разу.',
    },
    {
      id: 'reviews-3',
      author: 'Анна В.',
      rating: 4,
      date: '2026-05-03',
      text: 'Дизайн кухни получился отличным, но с подрядчиком по электрике возникли накладки — решили оперативно.',
    },
    {
      id: 'reviews-4',
      author: 'Дмитрий Р.',
      rating: 5,
      date: '2026-04-14',
      text: 'Заказывали интерьер офиса — сотрудники в восторге от зонирования и света.',
    },
    {
      id: 'reviews-5',
      author: 'Ольга П.',
      rating: 5,
      date: '2026-03-29',
      text: 'Реставрировали старинный буфет для гостиной — вернули ему вторую жизнь, выглядит как антикварная витрина.',
    },
  ];
}

export function demoPricing(): Record<string, unknown>[] {
  return [
    {
      id: 'pricing-1',
      name: 'Эскизный проект',
      price: 'от 1 500 ₽',
      period: 'за м²',
      featured: false,
      features: ['Планировочные решения', '2 концепции на выбор', 'Подбор палитры материалов'],
      cta: { label: 'Заказать эскиз', href: '/contacts/' },
    },
    {
      id: 'pricing-2',
      name: 'Полный дизайн-проект',
      price: 'от 2 800 ₽',
      period: 'за м²',
      featured: true,
      features: [
        'Полный комплект чертежей',
        '3D-визуализация всех помещений',
        'Смета и подбор мебели',
        'Авторский надзор включён',
      ],
      cta: { label: 'Обсудить проект', href: '/contacts/' },
    },
    {
      id: 'pricing-3',
      name: 'Авторский надзор',
      price: 'от 60 000 ₽',
      period: 'в месяц',
      featured: false,
      features: [
        'Еженедельные выезды на объект',
        'Контроль подрядчиков',
        'Согласование замен материалов',
      ],
      cta: { label: 'Узнать подробнее', href: '/contacts/' },
    },
  ];
}

export function demoFaq(): Record<string, unknown>[] {
  return [
    {
      id: 'faq-1',
      question: 'Сколько стоит дизайн-проект?',
      answer:
        'Считаем по площади — от 1 500 ₽ за м² для эскизного проекта и от 2 800 ₽ за м² для полного комплекта с визуализацией.',
    },
    {
      id: 'faq-2',
      question: 'Сколько времени занимает разработка проекта?',
      answer:
        'В среднем 4–6 недель на квартиру и 8–10 недель на дом — зависит от площади и количества правок.',
    },
    {
      id: 'faq-3',
      question: 'Вы сопровождаете ремонт?',
      answer:
        'Да, предлагаем авторский надзор — архитектор выезжает на объект и контролирует соответствие проекту.',
    },
    {
      id: 'faq-4',
      question: 'Работаете ли с коммерческими помещениями?',
      answer:
        'Да, делаем интерьеры офисов, кафе и шоурумов — с расчётом зонирования и норм освещённости.',
    },
  ];
}

export function demoRating(): Record<string, unknown> {
  return { value: 4.9, count: 87 };
}

export function demoShowcase(): Record<string, unknown>[] {
  return [
    {
      id: 'showcase-1',
      title: 'Замер и брифинг',
      description: 'Выезжаем на объект, обсуждаем пожелания и бюджет.',
      image: demoImage('showcase-1'),
    },
    {
      id: 'showcase-2',
      title: 'Концепция',
      description: 'Разрабатываем 2–3 варианта планировки и стиля.',
      image: demoImage('showcase-2'),
    },
    {
      id: 'showcase-3',
      title: '3D-визуализация',
      description: 'Показываем интерьер в реалистичной картинке до ремонта.',
      image: demoImage('showcase-3'),
    },
    {
      id: 'showcase-4',
      title: 'Реализация',
      description: 'Сопровождаем ремонт и расставляем мебель по проекту.',
      image: demoImage('showcase-4'),
    },
  ];
}

export interface DemoTeamMember {
  id: string;
  name: string;
  role: string;
  photo: string;
  bio: string;
}

export function demoTeam(): DemoTeamMember[] {
  return [
    {
      id: 'team-1',
      name: 'Анна Северцева',
      role: 'Главный архитектор и основатель',
      photo: demoImage('team-1'),
      bio: 'Больше 12 лет в дизайне интерьеров — руководит студией и ведёт ключевые проекты.',
    },
    {
      id: 'team-2',
      name: 'Павел Ковалёв',
      role: 'Дизайнер интерьера',
      photo: demoImage('team-2'),
      bio: 'Отвечает за концепции жилых пространств и подбор материалов.',
    },
    {
      id: 'team-3',
      name: 'Мария Ким',
      role: 'Визуализатор',
      photo: demoImage('team-3'),
      bio: 'Делает 3D-визуализации, по которым клиенты видят проект до начала ремонта.',
    },
    {
      id: 'team-4',
      name: 'Даниил Орлов',
      role: 'Архитектор',
      photo: demoImage('team-4'),
      bio: 'Ведёт коммерческие проекты — офисы, кафе и шоурумы.',
    },
    {
      id: 'team-5',
      name: 'Екатерина Волкова',
      role: 'Менеджер проектов',
      photo: demoImage('team-5'),
      bio: 'Координирует подрядчиков и следит за сроками на площадке.',
    },
  ];
}

export function demoNavigation(): Record<string, unknown> {
  return {
    phone: '+7 (495) 700-12-34',
    ctaLabel: 'Обсудить проект',
    menu: {
      about: 'О студии',
      services: 'Услуги',
      gallery: 'Как мы работаем',
      catalog: 'Портфолио',
      blog: 'Блог',
      contacts: 'Контакты',
    },
  };
}

export function demoFooter(): Record<string, unknown> {
  return {
    columns: {
      sections: {
        title: 'Разделы',
        links: {
          home: 'Главная',
          about: 'О студии',
          gallery: 'Как мы работаем',
          blog: 'Блог',
          contacts: 'Контакты',
        },
      },
      legal: {
        title: 'Правовое',
        links: {
          privacy: 'Политика конфиденциальности',
          consent: 'Согласие на обработку данных',
          terms: 'Пользовательское соглашение',
        },
      },
    },
    copyrightSuffix: 'Северная студия. Дизайн интерьеров.',
  };
}

export function demoAddress(): Record<string, unknown> {
  return { full: 'Москва, Проектируемый проезд, 4' };
}

export function demoPages(): Record<string, unknown> {
  return {
    about: {
      heading: {
        title: 'О Северной студии',
        subtitle: 'Проектируем интерьеры, в которых удобно жить и работать.',
      },
      intro: {
        eyebrow: 'История',
        title: 'От мастерской на двоих до команды из десяти',
        body: 'Начинали в 2015 году с одного архитектора и одного дизайнера — сегодня в студии работают десять человек: архитекторы, дизайнеры интерьера и визуализаторы. Вместе мы реализовали больше 120 проектов квартир, домов и коммерческих пространств.',
      },
      values: {
        eyebrow: 'Ценности',
        title: 'Три принципа, которые мы не меняем',
        subtitle: 'Индивидуальный подход, честные сроки и авторский надзор на каждом объекте.',
      },
    },
    contacts: {
      heading: {
        title: 'Контакты',
        subtitle: 'Ответим на вопросы и предложим удобное время для встречи.',
      },
    },
    gallery: {
      heading: {
        title: 'Как мы работаем',
        subtitle: 'Путь проекта от брифа до финальной фотосъёмки готового интерьера.',
      },
    },
  };
}

// ── Разделы портфолио ────────────────────────────────────────────────────

export interface DemoCategory {
  id: string;
  name: string;
  description?: string;
  image: string;
  parent?: string;
  priority: number;
}

export function demoCategories(): DemoCategory[] {
  return [
    {
      id: 'zhilye',
      name: 'Жилые интерьеры',
      description: 'Квартиры и частные дома',
      image: demoImage('cat-zhilye'),
      priority: 50,
    },
    {
      id: 'apartments',
      name: 'Квартиры',
      image: demoImage('cat-apartments'),
      parent: 'zhilye',
      priority: 10,
    },
    {
      id: 'houses',
      name: 'Частные дома',
      image: demoImage('cat-houses'),
      parent: 'zhilye',
      priority: 5,
    },
    {
      id: 'commercial',
      name: 'Коммерческие пространства',
      description: 'Офисы, кафе и шоурумы',
      image: demoImage('cat-commercial'),
      priority: 40,
    },
    {
      id: 'offices',
      name: 'Офисы',
      image: demoImage('cat-offices'),
      parent: 'commercial',
      priority: 10,
    },
    {
      id: 'cafes',
      name: 'Кафе и рестораны',
      image: demoImage('cat-cafes'),
      parent: 'commercial',
      priority: 5,
    },
    {
      id: 'restoration',
      name: 'Реставрация',
      description: 'Возвращаем к жизни мебель и элементы интерьера',
      image: demoImage('cat-restoration'),
      priority: 30,
    },
  ];
}

// ── Проекты (entries) ────────────────────────────────────────────────────────

export interface DemoProject {
  slug: string;
  frontmatter: Record<string, unknown>;
  body: string;
}

function project(
  slug: string,
  title: string,
  category: string,
  price: string,
  specs: string,
  leadTime: string,
  shortDescription: string,
  body: string,
  opts: {
    isHit?: boolean;
    isNew?: boolean;
    draft?: boolean;
    features: string[];
    brands: string[];
    priority: number;
  },
): DemoProject {
  return {
    slug,
    frontmatter: {
      title,
      category,
      shortDescription,
      image: demoImage(`${slug}-cover`),
      slider: [demoImage(`${slug}-s1`), demoImage(`${slug}-s2`)],
      gallery: [demoImage(`${slug}-g1`), demoImage(`${slug}-g2`), demoImage(`${slug}-g3`)],
      price,
      specs,
      leadTime,
      features: opts.features,
      brands: opts.brands,
      isHit: opts.isHit ?? false,
      isNew: opts.isNew ?? false,
      priority: opts.priority,
      draft: opts.draft ?? false,
      metaTitle: `${title} — портфолио Северной студии`,
      metaDescription: shortDescription,
    },
    body,
  };
}

export function demoProjects(): DemoProject[] {
  return [
    project(
      'kvartira-na-leninskom',
      'Квартира на Ленинском проспекте',
      'apartments',
      'от 1 400 000 ₽',
      '68 м², 3 комнаты',
      '3 месяца',
      'Светлая трёхкомнатная квартира для молодой семьи — тёплая палитра и много систем хранения.',
      '## О проекте\n\nЗадача — компактно уместить кабинет, детскую и гардеробную в 68 м², не потеряв ощущение простора. Решили встроенными шкафами вдоль коридора и светлой отделкой.\n\n**Материалы:** дуб, керамогранит, лён.',
      {
        isHit: true,
        priority: 95,
        features: ['Встроенные системы хранения', 'Тёплый пол в санузлах', 'Мебель на заказ'],
        brands: ['Дуб', 'Керамогранит', 'Лён'],
      },
    ),
    project(
      'studiya-na-patriarshih',
      'Студия на Патриарших',
      'apartments',
      'от 900 000 ₽',
      '34 м²',
      '2 месяца',
      'Компактная студия с раздвижной перегородкой между спальной и гостиной зонами.',
      '## О проекте\n\nРаздвижная перегородка с матовым стеклом делит студию на спальную и гостевую зоны, не отнимая свет у окна.',
      {
        isNew: true,
        priority: 80,
        features: ['Раздвижная перегородка', 'Мультифункциональная мебель'],
        brands: ['Фанера', 'Лён'],
      },
    ),
    project(
      'kvartira-v-hamovnikah',
      'Квартира в Хамовниках',
      'apartments',
      'от 2 100 000 ₽',
      '95 м², 4 комнаты',
      '4 месяца',
      'Четырёхкомнатная квартира в неоклассическом стиле с кабинетом и гардеробной.',
      '## О проекте\n\nНеоклассика без излишеств: спокойная палитра, латунная фурнитура, библиотека в кабинете хозяина.',
      {
        draft: true,
        priority: 60,
        features: ['Гардеробная комната', 'Кабинет с библиотекой'],
        brands: ['Мрамор', 'Латунь', 'Дуб'],
      },
    ),
    project(
      'odnushka-u-metro-aeroport',
      'Однушка у метро «Аэропорт»',
      'apartments',
      'от 780 000 ₽',
      '41 м²',
      '6 недель',
      'Малогабаритная квартира для одного человека — акцент на многофункциональной мебели.',
      '## О проекте\n\nКровать-трансформер освобождает гостиную днём, компактная кухня спрятана за раздвижным фасадом.',
      {
        priority: 40,
        features: ['Кровать-трансформер', 'Компактная кухня'],
        brands: ['ЛДСП', 'Текстиль'],
      },
    ),
    project(
      'penthaus-na-kutuzovskom',
      'Пентхаус на Кутузовском',
      'apartments',
      'от 4 500 000 ₽',
      '140 м², 2 уровня',
      '6 месяцев',
      'Двухуровневая квартира с панорамными окнами и приватной террасой.',
      '## О проекте\n\nВерхний уровень — терраса с озеленением и домашний кинотеатр, нижний — гостевая и парадная зона с панорамным остеклением.',
      {
        isHit: true,
        priority: 90,
        features: ['Панорамное остекление', 'Терраса с озеленением', 'Домашний кинотеатр'],
        brands: ['Натуральный камень', 'Дуб', 'Латунь'],
      },
    ),
    project(
      'kvartira-dlya-kollektsionera',
      'Квартира для коллекционера',
      'apartments',
      'от 1 900 000 ₽',
      '76 м²',
      '4 месяца',
      'Интерьер с музейным светом для художественной коллекции и открытыми стеллажами.',
      '## О проекте\n\nОткрытые металлические стеллажи и точечная подсветка превращают гостиную в галерею — коллекция хозяина в центре внимания.',
      {
        draft: true,
        priority: 35,
        features: ['Музейный свет', 'Открытые стеллажи'],
        brands: ['Металл', 'Дуб'],
      },
    ),
    project(
      'dom-v-podmoskovye',
      'Дом в Подмосковье',
      'houses',
      'от 5 800 000 ₽',
      '210 м²',
      '8 месяцев',
      'Загородный дом для большой семьи — тёплые материалы и камин в гостиной.',
      '## О проекте\n\nДвусветная гостиная с камином и домашний офис на втором этаже — дом спроектирован под большую семью с гостями на выходных.',
      {
        isHit: true,
        priority: 88,
        features: ['Камин', 'Тёплый пол', 'Домашний офис'],
        brands: ['Дуб', 'Камень', 'Лён'],
      },
    ),
    project(
      'taunhaus-v-nemchinovke',
      'Таунхаус в Немчиновке',
      'houses',
      'от 3 900 000 ₽',
      '165 м², 3 этажа',
      '5 месяцев',
      'Трёхэтажный таунхаус с кабинетом на мансарде и детской комнатой.',
      '## О проекте\n\nМансарда отдана под кабинет с наклонным потолком, на первом этаже — открытая кухня-гостиная для всей семьи.',
      {
        priority: 50,
        features: ['Мансардный кабинет', 'Детская с игровой зоной'],
        brands: ['Дерево', 'Текстиль'],
      },
    ),
    project(
      'dom-u-ozera',
      'Дом у озера',
      'houses',
      'от 7 200 000 ₽',
      '260 м²',
      '9 месяцев',
      'Загородный дом с панорамными окнами на озеро и открытой террасой для отдыха.',
      '## О проекте\n\nГлавный фасад дома — сплошное остекление в пол с видом на воду; терраса и сауна продолжают этот же тёплый минимализм.',
      {
        isNew: true,
        priority: 55,
        features: ['Панорамные окна', 'Открытая терраса', 'Сауна'],
        brands: ['Дуб', 'Камень'],
      },
    ),
    project(
      'ofis-it-kompanii',
      'Офис IT-компании',
      'offices',
      'от 2 600 000 ₽',
      '320 м²',
      '3 месяца',
      'Open-space для команды из 60 человек с переговорными и зоной отдыха.',
      '## О проекте\n\nАкустические панели гасят шум open-space, а зона отдыха с кухней-гостиной работает как неформальное место встреч.',
      {
        priority: 65,
        features: ['Акустические панели', 'Переговорные с шумоизоляцией', 'Кухня-гостиная'],
        brands: ['Металл', 'Дерево', 'Стекло'],
      },
    ),
    project(
      'ofis-yuridicheskoy-firmy',
      'Офис юридической фирмы',
      'offices',
      'от 1 800 000 ₽',
      '180 м²',
      '2 месяца',
      'Сдержанный интерьер для приёма клиентов — переговорные и кабинеты партнёров.',
      '## О проекте\n\nТёмный дуб и кожа в переговорных создают деловую атмосферу для встреч с клиентами, ресепшн встречает первым.',
      {
        draft: true,
        priority: 45,
        features: ['Кабинеты партнёров', 'Ресепшн', 'Переговорная'],
        brands: ['Дуб', 'Кожа'],
      },
    ),
    project(
      'kofeynya-na-patrikah',
      'Кофейня на Патриках',
      'cafes',
      'от 1 200 000 ₽',
      '60 м²',
      '2 месяца',
      'Уютная кофейня с барной стойкой из массива и видом на улицу.',
      '## О проекте\n\nБарная стойка из массива дуба — композиционный центр зала, витринные окна работают на естественный свет весь день.',
      {
        isNew: true,
        priority: 70,
        features: ['Барная стойка из массива', 'Витринные окна'],
        brands: ['Дуб', 'Латунь', 'Керамика'],
      },
    ),
    project(
      'restoran-sredizemnomorskoy-kuhni',
      'Ресторан средиземноморской кухни',
      'cafes',
      'от 3 100 000 ₽',
      '150 м², зал на 80 мест',
      '4 месяца',
      'Ресторан с открытой кухней и залом на 80 посадочных мест.',
      '## О проекте\n\nОткрытая кухня видна из зала — часть впечатления от ужина. Летняя веранда расширяет зал в тёплый сезон.',
      {
        priority: 42,
        features: ['Открытая кухня', 'Зал на 80 мест', 'Летняя веранда'],
        brands: ['Камень', 'Дерево', 'Керамика'],
      },
    ),
    project(
      'restavratsiya-bufeta-xix-veka',
      'Реставрация буфета XIX века',
      'restoration',
      'от 45 000 ₽',
      '—',
      '3 недели',
      'Вернули к жизни антикварный буфет из массива ореха — заменили фурнитуру и восстановили лак.',
      '## О проекте\n\nБуфет достался клиенту в наследство — сняли старый лак, восстановили резьбу и заменили латунную фурнитуру на историческую копию.',
      {
        priority: 30,
        features: ['Восстановление лакового покрытия', 'Замена фурнитуры'],
        brands: ['Орех', 'Латунь'],
      },
    ),
    project(
      'restavratsiya-kaminnogo-portala',
      'Реставрация каминного портала',
      'restoration',
      'от 90 000 ₽',
      '—',
      '5 недель',
      'Восстановили лепнину и мраморную облицовку каминного портала в квартире в Хамовниках.',
      '## О проекте\n\nЧасть лепнины была утрачена — воссоздали недостающие фрагменты по сохранившимся образцам и отполировали мраморную облицовку.',
      {
        draft: true,
        priority: 25,
        features: ['Восстановление лепнины', 'Полировка мрамора'],
        brands: ['Мрамор', 'Гипс'],
      },
    ),
  ];
}

export const DEMO_ENTRIES_CONTRACT: EntriesListContract = {
  label: 'Портфолио работ',
  routeBase: '/portfolio',
  body: { enabled: true, format: 'markdown', label: 'Подробное описание проекта (необязательно)' },
};

/** Минимальный набор страниц демо-сайта + карта полей — для пикера страниц и
 *  кросс-страничного фокуса Editor'а (best-effort, как и на живом сайте). */
export function demoSitePages(): SitePages {
  const projectPaths = demoProjects().map((p) => {
    const cat = demoCategories().find((c) => c.id === p.frontmatter['category']);
    const catPath = cat?.parent ? `${cat.parent}/${cat.id}` : (cat?.id ?? '');
    return `/portfolio/${catPath}/${p.slug}/`;
  });
  return {
    pages: ['/', '/about/', '/contacts/', '/portfolio/', ...projectPaths],
    fieldPages: {
      'hero::title': ['/'],
      'hero::subtitle': ['/'],
      'hero::badge': ['/'],
      'navigation::phone': ['/', '/about/', '/contacts/'],
      'footer::copyrightSuffix': ['/', '/about/', '/contacts/'],
      'address::full': ['/contacts/'],
      'pages::about.heading.title': ['/about/'],
      'pages::contacts.heading.title': ['/contacts/'],
    },
  };
}
