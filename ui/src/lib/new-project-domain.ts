import { isRoutableDomain } from '@fd/shared';
import { servesWeb, type ProjectType } from './project-type';

/**
 * Поле «Домен» мастера создания проекта (ROADMAP §3.1).
 *
 * Серверная половина существовала всё это время — `createProjectSchema.domain`
 * (`packages/shared/src/validators/project.ts`), проверка владения адресом в
 * `POST /api/projects` и запись в `createProject`, — а мастер поля не показывал:
 * домен привязывали отдельным походом на вкладку «Домен» ПОСЛЕ первого деплоя.
 * То есть первый деплой всегда выкатывался на адрес платформы, и владелец шёл
 * настраивать домен на уже живой сайт.
 *
 * Два правила, из-за которых поле нельзя показывать всем:
 *
 * 1. **Воркеру домен запрещён схемой.** `serviceEntrySchema` (и `servesWeb` в
 *    `ui/src/lib/project-type.ts`) не дают фоновому процессу ни порта, ни
 *    адреса — предложить ему домен значило бы предложить то, что API отклонит
 *    (ровно класс дефекта QA F-13).
 * 2. **На guest-сервере Caddy не наш.** `caddy-service.ts` выходит из
 *    `applySiteConfig` на `server.profile === 'guest'`, то есть панель туда
 *    вообще не пишет конфиг: домен сохранился бы в базе и не заработал бы
 *    никогда. Guest выведен из эксплуатации, но существующие строки живы.
 *
 * Формат проверяем `isRoutableDomain` из `@fd/shared` — тем же правилом, что
 * `serviceDomainSchema` на сервере (инвариант 1: контракт в одном месте).
 * Уникальность и зарезервированные хосты знает только сервер (`addressOwner` —
 * ему нужна база), поэтому 409 отсюда не предсказать, и он честно долетает
 * тостом.
 */

/** Максимум `serviceDomainSchema` — FQDN длиннее 253 байт не бывает. */
const MAX_DOMAIN_LENGTH = 253;

/** Показывать ли поле «Домен» на шагах «Настройки» и «Обзор». */
export function domainApplies(type: ProjectType, isGuest: boolean): boolean {
  return servesWeb(type) && !isGuest;
}

/**
 * Что не так с введённым доменом; `null` — всё в порядке (в том числе для
 * пустой строки: домен НЕобязателен, адрес платформы работает и без него).
 */
export function projectDomainProblem(value: string): string | null {
  const domain = value.trim();
  if (!domain) return null;
  if (domain.length > MAX_DOMAIN_LENGTH) return 'Слишком длинный домен';
  if (!isRoutableDomain(domain)) {
    return 'Похоже на опечатку: ждём вид example.com или shop.example.com (не IP-адрес)';
  }
  return null;
}

/** Можно ли уходить с шага «Настройки»: пусто — можно, мусор — нет. */
export function isProjectDomainReady(value: string): boolean {
  return projectDomainProblem(value) === null;
}

/**
 * Половина тела `createProject`, отвечающая за домен. `allowed === false`
 * (воркер или guest-сервер) выкидывает набранное значение: поле в этот момент
 * скрыто, и отправить его значило бы отправить то, чего владелец уже не видит.
 */
export function projectDomainPayload(value: string, allowed: boolean): { domain?: string } {
  if (!allowed) return {};
  const domain = value.trim();
  if (!domain || projectDomainProblem(domain)) return {};
  return { domain };
}
