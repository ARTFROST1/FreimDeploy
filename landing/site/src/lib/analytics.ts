/**
 * ============================================================================
 *  ANALYTICS — thin, provider-agnostic wrapper (Yandex Metrika default).
 * ----------------------------------------------------------------------------
 *  The counter id comes from PUBLIC_YANDEX_METRIKA_ID. If it's empty the
 *  wrapper becomes a no-op, so the site works fine with tracking disabled.
 *
 *  Conversion goals live in one place (GOALS). Track a goal from any client
 *  script with `reachGoal(GOALS.CTA_CLICK)` or declaratively in markup with
 *  `data-goal="..."` (see BaseLayout's delegated click handler).
 * ============================================================================
 */

/**
 * Гейт согласия: грузить tag.js только после «Принять» в cookie-баннере.
 *
 * ЖИВЁТ ЗДЕСЬ, А НЕ В КОМПОНЕНТЕ, потому что у флага два потребителя, и
 * второй — юридический: `LEGAL.processors.metrika.consentGated`
 * (`src/config/legal.ts`) решает, печатает ли политика обещание «до согласия
 * аналитика не запускается». Пока это были две константы, они разошлись:
 * компонент грузил счётчик сразу, а документ обещал обратное. Один источник —
 * и расходиться нечему.
 *
 * ВЫКЛЮЧЕН по умолчанию осознанно: на боевом проекте гейт стоил 85% данных —
 * 141 посетитель по логам сервера против 19 визитов в Метрике за сутки
 * (`docs/ANALYTICS-PITFALLS.md`, ошибка №2). Включение —
 * `PUBLIC_METRIKA_CONSENT_GATE=1` — решение владельца и юриста, а не
 * умолчание; политика подстроится сама.
 */
export const CONSENT_GATE: boolean = /^(1|true)$/i.test(
  String(import.meta.env.PUBLIC_METRIKA_CONSENT_GATE ?? '').trim(),
);

export const METRIKA_ID: number | null = (() => {
  const raw = import.meta.env.PUBLIC_YANDEX_METRIKA_ID;
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
})();

/**
 * Central registry of conversion goals — ПОЛНЫЙ список целей сайта.
 * Каждую нужно завести в интерфейсе Метрики как «JavaScript-событие»
 * с идентификатором = значению ниже (см. docs/recipes/metrika-guide.md);
 * не заведена — reachGoal уходит в пустоту без ошибок.
 *
 * Инлайн- и бандл-скрипты компонентов используют те же имена строками:
 * ConversionTracking.astro (messenger_click / social_click /
 * data-goal), EngagementTracking.astro (engaged_visitor / deep_scroll),
 * VideoEmbed.astro (video_play). Меняешь имя здесь — проверь grep'ом по строке.
 *
 * Ненужные проекту цели удаляй вместе с их потребителями (grep по значению).
 */
export const GOALS = {
  /** Клик в мессенджер (whatsapp/telegram/max) — автодетект по href. */
  MESSENGER_CLICK: 'messenger_click',
  /** Клик в соцсеть (vk/instagram/youtube) — автодетект по href. */
  SOCIAL_CLICK: 'social_click',
  /** Клик по CTA-кнопкам (data-goal, {source}). */
  CTA_CLICK: 'cta_click',
  /** Запуск видео (ленивый фасад ui/VideoEmbed). */
  VIDEO_PLAY: 'video_play',
  /** 60% глубины скролла на длинной странице (EngagementTracking). */
  DEEP_SCROLL: 'deep_scroll',
  /** 60 секунд на сайте, раз за сессию (EngagementTracking). */
  ENGAGED_VISITOR: 'engaged_visitor',
  /** Промпт для AI-агента лёг в буфер (ui/AiPromptButton, {source}). */
  AI_PROMPT_COPY: 'ai_prompt_copy',

  // ── Цели лендинга Freim Deploy ──────────────────────────────────────
  // У этого сайта нет форм, и «заявка» тут не событие: посетитель либо
  // уносит команду установки, либо уходит смотреть демо, код или доки.
  // Поэтому конверсия здесь — намерение, а не отправка.

  /** Команда установки лёг­ла в буфер — самый сильный сигнал намерения на
   *  этом сайте: человек собрался ставить платформу. {source}: manual | ai. */
  INSTALL_COPY: 'install_copy',
  /** Открыл `install.sh` — читает, что именно выполнит на своём сервере. */
  INSTALLER_READ: 'installer_read',
  /** Ушёл в репозиторий. {source}: header | footer | menu | docs. */
  GITHUB_CLICK: 'github_click',
  /** Открыл раздел документации. {source}: header | footer | menu. */
  DOCS_OPEN: 'docs_open',
} as const;

export type GoalId = (typeof GOALS)[keyof typeof GOALS];

declare global {
  interface Window {
    ym?: (id: number, method: string, ...args: unknown[]) => void;
    __ymId?: number;
  }
}

/** Fire a Metrika conversion goal. Safe to call before the counter loads. */
export function reachGoal(
  goal: GoalId | string,
  params?: Record<string, unknown>,
  callback?: () => void,
): void {
  if (typeof window === 'undefined' || !window.ym || !METRIKA_ID) {
    callback?.(); // аналитика недоступна — сценарий продолжается как обычно
    return;
  }
  try {
    // ВАЖНО: callback Метрики вызывается ПОСЛЕ фактической отправки цели.
    // Он обязателен везде, где сразу за целью идёт переход на другую страницу
    // или закрытие вкладки: иначе цель остаётся в очереди и умирает вместе с
    // выгружаемой страницей. Так на боевом проекте потерялись ВСЕ конверсии
    // отправки формы — в Метрике 0 достижений при живых заявках в базе.
    // Подробности: docs/ANALYTICS-PITFALLS.md, ошибка №1.
    if (params && Object.keys(params).length) {
      window.ym(METRIKA_ID, 'reachGoal', goal, params, callback);
    } else {
      window.ym(METRIKA_ID, 'reachGoal', goal, undefined, callback);
    }
  } catch {
    /* never let analytics break UX */
    callback?.();
  }
}
