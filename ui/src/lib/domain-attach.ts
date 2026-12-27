/**
 * Что именно панель отправляет, когда владелец нажимает «Добавить домен»
 * (ROADMAP §3.4, `docs/DOMAINS.md` «Next steps» п. 1).
 *
 * Диалог спрашивает две вещи разом — имя и что оно делает, — а на сервере это
 * два разных входа. Раньше оба режима шли одним путём: `PUT /:id/domain`
 * (привязать полноценным адресом) и следом `PATCH /:id/domain/redirect`. Для
 * домена, заведённого ИСКЛЮЧИТЕЛЬНО ради перенаправления, первый шаг лишний и
 * вреден: он на секунду включает обслуживание сайта на имени, которое
 * обслуживать не собирались, а если это ПЕРВЫЙ домен проекта — ещё и
 * записывает его в `projects.domain`, то есть делает «основным доменом
 * проекта» имя, которое сайт не отдаёт. `PATCH` с §3.4 умеет создать строку
 * сам, так что redirect-only домену хватает одного запроса.
 *
 * Чистый модуль: фронт-тесты CI не могут импортировать .tsx (react не
 * установлен на этапе тестов) — та же конвенция, что у domain-status.ts и
 * domain-move.ts.
 */

export interface DomainAttachInput {
  /** Куда вести. null — домен отдаёт сайт проекта. */
  redirectTo: string | null;
  redirectStatus: number;
}

export interface DomainAttachPlan {
  /** Звать `PUT /:id/domain` — то есть завести домен обслуживающим адресом. */
  attach: boolean;
  /** Звать `PATCH /:id/domain/redirect`; null — редиректа нет вовсе. */
  redirect: { redirectTo: string; redirectStatus: number } | null;
}

export function planDomainAttach(input: DomainAttachInput): DomainAttachPlan {
  const target = input.redirectTo?.trim();
  if (!target) return { attach: true, redirect: null };
  return {
    // Ровно один запрос: PATCH создаёт redirect-only строку сам и НЕ трогает
    // `projects.domain`.
    attach: false,
    redirect: { redirectTo: target, redirectStatus: input.redirectStatus },
  };
}
