import type { ServiceRuntime, ServiceRole } from '@fd/shared';

import { t } from '@/i18n';

export const POLLING_INTERVALS = {
  systemMetrics: 10_000,
  projects: 30_000,
  deployStream: 1_000,
  logs: 5_000,
} as const;

/**
 * Пять смысловых состояний статус-бэйджа (§1.5 дизайн-спеки) — цвет всегда
 * из токена `--color-status-*` (tokens.css), не сырой Tailwind-палитры
 * (Minor 5, финальное ревью поставки 1: раньше эти три карты держали свою
 * параллельную шкалу `emerald/blue/red/amber/zinc`, которая визуально
 * совпадала с токенами только потому, что никто её не расходил). Все три
 * карты покрывают одинаковый набор ключей, включая `idle` (Minor 6: раньше
 * его не было в `STATUS_BG_COLORS`, спасал только строковый фолбэк в
 * `status-badge.tsx`).
 */
export const STATUS_COLORS = {
  active: 'bg-status-success',
  success: 'bg-status-success',
  deploying: 'bg-status-building',
  building: 'bg-status-building',
  queued: 'bg-status-building',
  error: 'bg-status-error',
  failed: 'bg-status-error',
  warning: 'bg-status-warning',
  created: 'bg-status-idle',
  stopped: 'bg-status-idle',
  idle: 'bg-status-idle',
  // Deliberate, not a failure — grey like stopped/created, not red like failed.
  cancelled: 'bg-status-idle',
} as const;

export const STATUS_TEXT_COLORS = {
  active: 'text-status-success',
  success: 'text-status-success',
  deploying: 'text-status-building',
  building: 'text-status-building',
  queued: 'text-status-building',
  error: 'text-status-error',
  failed: 'text-status-error',
  warning: 'text-status-warning',
  created: 'text-status-idle',
  stopped: 'text-status-idle',
  idle: 'text-status-idle',
  cancelled: 'text-status-idle',
} as const;

/**
 * Фон статус-бэйджа — тот же цвет, что и текст (STATUS_TEXT_COLORS), но при
 * 12% непрозрачности (§1.5 дизайн-спеки: «текст цветом статуса, фон 12%,
 * пилюля, без рамки»). Отдельная карта, а не вычисление из STATUS_TEXT_COLORS
 * строкой — так классы остаются статичными литералами для Tailwind JIT.
 */
export const STATUS_BG_COLORS = {
  active: 'bg-status-success/12',
  success: 'bg-status-success/12',
  deploying: 'bg-status-building/12',
  building: 'bg-status-building/12',
  queued: 'bg-status-building/12',
  error: 'bg-status-error/12',
  failed: 'bg-status-error/12',
  warning: 'bg-status-warning/12',
  created: 'bg-status-idle/12',
  stopped: 'bg-status-idle/12',
  idle: 'bg-status-idle/12',
  cancelled: 'bg-status-idle/12',
} as const;

/**
 * Узнаваемые цвета рантайма для бэйджа сервиса (`service-card.tsx`) —
 * СОЗНАТЕЛЬНОЕ исключение из правила «только токены», в отличие от трёх карт
 * выше.
 *
 * Здесь цвет не значит ни статуса, ни действия: это ИДЕНТИЧНОСТЬ рантайма,
 * ровно как логотип. Перевести `node` на `--status-success` значило бы сказать
 * «сервис успешен», а `python` на `--link` — «сюда можно нажать»; статусный
 * токен у бэйджа рядом уже занят настоящим статусом (точка слева), и два
 * разных смысла одним цветом схлопнулись бы в один. Своей шкалы «три
 * различимых нейтральных оттенка» в токенах нет и заводить её ради одного
 * бэйджа не стоит.
 *
 * Обе темы тут разведены ВРУЧНУЮ (`-600` на белом, `-400` на чёрном) — это и
 * есть цена исключения, и её надо платить: без светлой половины `-500` дал бы
 * 2.8:1 на белой карточке. Добавляешь четвёртый рантайм — добавляй парой.
 */
export const SERVICE_RUNTIME_COLORS: Record<ServiceRuntime, string> = {
  node: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400',
  python: 'bg-sky-500/15 text-sky-600 dark:text-sky-400',
  static: 'bg-violet-500/15 text-violet-600 dark:text-violet-400',
};

/**
 * Подписи рантайма и роли: КЛЮЧ — значение API (`node`, `web`), ЗНАЧЕНИЕ —
 * подпись из словаря (`ui/src/i18n/components.ts`). Карта остаётся здесь,
 * потому что по ней смотрят и бэйдж сервиса, и селект в диалоге создания.
 */
export const SERVICE_RUNTIME_LABELS: Record<ServiceRuntime, string> = {
  node: t('componentsRuntimeNode'),
  python: t('componentsRuntimePython'),
  static: t('componentsRuntimeStatic'),
};

export const SERVICE_ROLE_LABELS: Record<ServiceRole, string> = {
  web: t('componentsRoleWeb'),
  worker: t('componentsRoleWorker'),
};

export const FRAMEWORK_ICONS: Record<string, string> = {
  nextjs: 'Globe',
  nuxt: 'Globe',
  astro: 'Rocket',
  'astro-ssr': 'Rocket',
  'astro-static': 'Rocket',
  remix: 'Disc',
  vite: 'Zap',
  cra: 'Atom',
  express: 'Server',
  fastify: 'Bolt',
  hono: 'Flame',
  nestjs: 'Box',
  sveltekit: 'Globe',
  koa: 'Server',
  static: 'FileText',
  unknown: 'HelpCircle',
};
