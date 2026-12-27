import { useCallback, useEffect, useSyncExternalStore } from 'react';

export type Theme = 'dark' | 'light' | 'system';

const STORAGE_KEY = 'fd-theme';

function systemPrefersDark(): boolean {
  return typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches;
}

function resolveTheme(theme: Theme): 'dark' | 'light' {
  return theme === 'system' ? (systemPrefersDark() ? 'dark' : 'light') : theme;
}

function applyTheme(theme: Theme): void {
  document.documentElement.classList.toggle('dark', resolveTheme(theme) === 'dark');
}

function readStoredTheme(): Theme | null {
  if (typeof window === 'undefined') return null;
  const stored = window.localStorage.getItem(STORAGE_KEY);
  return stored === 'dark' || stored === 'light' || stored === 'system' ? stored : null;
}

// Дефолт приложения, заданный через `initTheme` — модульная переменная, а не
// константа: `useTheme()` монтируется ПОСЛЕ `initTheme(default)` в entry-файле
// (main.tsx), но её собственный стартовый `useState` раньше падал на жёстко
// зашитое `'system'`, перебивая только что применённый app-default (I1,
// финальное ревью поставки 1) — на светлой ОС панель на мгновение показывала
// тёмную тему (от initTheme), а затем useTheme переключал её на светлую.
let appDefaultTheme: Theme = 'system';

// Единый источник правды на модуль (I1, финальное ревью поставки 3): раньше
// `useTheme()` был чистым локальным `useState` без общего стора — второй
// смонтированный вызов (панель теперь держит и `<Sidebar>` с переключателем,
// и `<Toaster theme={resolvedTheme}>` в `main.tsx`) не узнавал о
// переключении темы из первого, пока сам не перерендерился по другой
// причине: DOM-класс обновлялся (тема визуально менялась), а
// `resolvedTheme` второго потребителя оставался устаревшим — тосты не
// следовали за темой. `useSyncExternalStore` — штатный React-примитив ровно
// для этого случая (один изменяемый источник вне React, несколько
// подписчиков).
let currentTheme: Theme | null = null;

function ensureCurrentTheme(): Theme {
  if (currentTheme === null) {
    currentTheme = readStoredTheme() ?? appDefaultTheme;
  }
  return currentTheme;
}

const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function notify(): void {
  listeners.forEach((listener) => listener());
}

function getThemeSnapshot(): Theme {
  return ensureCurrentTheme();
}

// Minor 2 (финальное ревью поставки 3): `resolvedTheme` — отдельный снэпшот,
// а не производная от `theme` внутри компонента. При смене системной темы в
// режиме `system` сам `theme` не меняется («system» остаётся «system»), но
// то, во что он резолвится, — да; отдельный снэпшот даёт
// `useSyncExternalStore` реальное новое значение для сравнения (примитив
// `'light' !== 'dark'`), а не бесполезный `setState` с тем же значением,
// который React бы просто проигнорировал.
function getResolvedSnapshot(): 'dark' | 'light' {
  return resolveTheme(ensureCurrentTheme());
}

function setGlobalTheme(next: Theme): void {
  currentTheme = next;
  if (typeof window !== 'undefined') {
    window.localStorage.setItem(STORAGE_KEY, next);
  }
  applyTheme(next);
  notify();
}

/**
 * Инициализирует тему при старте приложения — вызвать один раз в entry-файле
 * (например, `initTheme('dark')` в `main.tsx`) до первого рендера, чтобы не
 * было мигания темы. Приоритет: сохранённый выбор пользователя > дефолт,
 * заданный приложением. Дефолт запоминается для `useTheme()`, который
 * монтируется следом и обязан уважать то же приоритетное правило, а не
 * падать на `'system'`.
 */
export function initTheme(defaultTheme: Theme): void {
  appDefaultTheme = defaultTheme;
  currentTheme = readStoredTheme() ?? defaultTheme;
  applyTheme(currentTheme);
}

/**
 * Хук переключателя темы: `dark | light | system`, хранится в
 * `localStorage("fd-theme")`, применяется классом `dark` на
 * `document.documentElement`. При `system` следит за
 * `prefers-color-scheme` живьём. Стартовое значение — сохранённый выбор
 * пользователя, а если его нет — дефолт приложения из `initTheme` (не
 * жёсткое `'system'`), иначе переключатель показывал бы «Системная» на
 * чистом браузере вместо реального app-default.
 *
 * Все смонтированные вызовы читают один и тот же модульный стор через
 * `useSyncExternalStore` — переключение темы в одном месте (сайдбар) сразу
 * видно в другом (например, `<Toaster>` в `main.tsx`), без лишнего рендера
 * между ними.
 */
export function useTheme() {
  const theme = useSyncExternalStore(subscribe, getThemeSnapshot, getThemeSnapshot);
  const resolvedTheme = useSyncExternalStore(subscribe, getResolvedSnapshot, getResolvedSnapshot);

  useEffect(() => {
    if (theme !== 'system' || typeof window === 'undefined') return;
    const mql = window.matchMedia('(prefers-color-scheme: dark)');
    const handleChange = () => {
      applyTheme('system');
      notify();
    };
    mql.addEventListener('change', handleChange);
    return () => mql.removeEventListener('change', handleChange);
  }, [theme]);

  const setTheme = useCallback((next: Theme) => {
    setGlobalTheme(next);
  }, []);

  return { theme, setTheme, resolvedTheme };
}
