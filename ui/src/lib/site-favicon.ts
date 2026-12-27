/**
 * Фавиконки проектов.
 *
 * Источник — свой роут панели, куда сервер заранее скачал иконку с сайта
 * (server/src/services/favicon-service.ts). Прямого запроса браузера в
 * `https://<домен>/favicon.ico` здесь больше нет: он ходил в чужой домен при
 * каждом показе списка проектов и давал cross-origin картинку, из которой
 * нельзя достать цвета для градиента превью (canvas «отравлен»).
 */

/** Адрес скачанной иконки проекта. 404 — иконки нет, рисуем инициалы. */
export function projectFaviconSrc(projectId: string): string | null {
  const id = projectId.trim();
  if (!id) return null;
  return `/api/projects/${encodeURIComponent(id)}/favicon`;
}

/**
 * Инициалы проекта для буквенного фолбэка: первая буква первых двух слов, а
 * для однословного имени — первые два символа. Кириллица ок (без
 * транслитерации). Дефис/подчёркивание словом не считаются — только пробелы.
 */
export function projectInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '';
  if (words.length === 1) {
    return words[0]!.slice(0, 2).toLocaleUpperCase();
  }
  return (words[0]!.slice(0, 1) + words[1]!.slice(0, 1)).toLocaleUpperCase();
}

/**
 * Один символ проекта — первая буква первого слова. Нужен там, где двух
 * инициалов не помещается (свёрнутый сайдбар, 16px-бокс, единственный
 * различающий сигнал — см. `SiteFavicon` и `sidebar-project-item.tsx`):
 * одна буква заметно уже пары и укладывается в пол 12px с запасом даже на
 * широких символах (Ш/Ж/Ю/W/M) — измерено реальным рендером, подробности
 * в task-6-report.md.
 */
export function projectInitial(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '';
  return words[0]!.slice(0, 1).toLocaleUpperCase();
}
