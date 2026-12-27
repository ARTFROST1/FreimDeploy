/**
 * Адреса ОТДЕЛЬНЫХ сервисов проекта для вкладки «Домен» (ROADMAP §9.3).
 *
 * До §9.3 не-primary web/static-сервис маршрутизировался только через явно
 * заданный `services.domain`, и показывать на этой вкладке было почти нечего.
 * Теперь у каждого такого сервиса есть выводимый поддомен
 * `<сервис>.<проект>.<домен платформы>` — ровно та же гарантия, что даёт
 * проекту его платформенный адрес, только уровнем ниже, — и владельцу нужно
 * место, где он его увидит и скопирует.
 *
 * Чистый модуль: фронт-тесты CI не могут импортировать .tsx (react не
 * установлен на этапе тестов) — конвенция domain-status.ts / domain-move.ts.
 */

export interface ServiceAddressEntry {
  name: string;
  /** Что сервис отдаёт как главный адрес: свой домен, иначе выводимый. */
  address: string | null;
  /** Выводимый поддомен; null — выводить не из чего (нет домена платформы). */
  platformAddress: string | null;
}

export interface ServiceAddressRow {
  service: string;
  address: string;
  /** Адрес выдан платформой (не куплен владельцем) — это стоит сказать вслух. */
  derived: boolean;
}

/**
 * Строки для карточки «Адрес платформы»: каждый сервис, КРОМЕ primary (его
 * адрес — это `platform`, он уже показан отдельной строкой выше), у которого
 * адрес вообще есть.
 *
 * Primary опознаётся по совпадению его выводимого имени с адресом проекта, а
 * не по порядку в списке: порядок здесь — `serviceResolveOrder` сервера, и
 * завязываться на «первый элемент» значило бы держать копию правила выбора
 * primary во фронте (инвариант 12 карты caddy-domains.md).
 */
export function serviceAddressRows(input: {
  platform: string | null;
  services: ServiceAddressEntry[];
}): ServiceAddressRow[] {
  const rows: ServiceAddressRow[] = [];
  for (const service of input.services) {
    if (input.platform && service.platformAddress === input.platform) continue; // primary
    if (!service.address) continue; // выводить не из чего и домена нет
    rows.push({
      service: service.name,
      address: service.address,
      derived: service.address === service.platformAddress,
    });
  }
  return rows;
}
