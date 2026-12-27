/**
 * Отчёт `domainMove` из `PUT /api/settings` → то, что показать владельцу.
 *
 * Смена домена платформы — единственное действие в панели, которое переселяет
 * сразу три вида адресов (панель, CMS-портал, платформенный адрес каждого
 * сайта) и половину последствий оставляет ВНЕ базы панели: конфиг Caddy на
 * каждом сервере и хранимую копию `siteUrl` в базе портала. Пока ответ был
 * `{updated: true}`, тост говорил «Домен обновлён» одинаково и когда всё
 * получилось, и когда панель осталась на старом адресе, а удалённому серверу
 * конфиг не доехал.
 *
 * Чистый модуль: фронт-тесты CI не могут импортировать .tsx (react не
 * установлен на этапе тестов) — та же конвенция, что у domain-status.ts.
 */

import type { GithubAppWebhookSync } from '@fd/shared';

export interface DomainMoveReport {
  /** Адрес, на котором панель отвечает ПОСЛЕ сохранения; null — домена нет. */
  panelDomain: string | null;
  /** Панель переехала сама, вслед за доменом платформы. */
  panelMoved: boolean;
  /** Серверы, которым конфиг Caddy применить не удалось. */
  caddyFailed: Array<{ serverId: string; error: string }>;
  /** Локального сервера в базе нет — панель осталась на 127.0.0.1. */
  caddySkipped: string | null;
  /**
   * Зоны серверов, переехавшие вслед за доменом (PLT-F26). Необязательное:
   * старый ответ панели поля не несёт, и молчание для него правильнее
   * выдуманного списка.
   */
  serverZones?: Array<{ serverName: string; from: string; to: string; ip: string | null }>;
  /** Синхронизация siteUrl у клиентов CMS-портала. */
  portal: {
    updated: number;
    skipped: number;
    failed: Array<{ id: string; reason: string }>;
    unavailable: string | null;
  };
  /**
   * Исход сверки вебхука GitHub App с новым доменом (ROADMAP §8.0). Панель
   * переводит вебхук сама; здесь — получилось ли. Необязательное: без App
   * поле по смыслу пустое, а молчание правильнее выдуманного предупреждения.
   */
  githubAppWebhook?: GithubAppWebhookSync;
}

export interface DomainMoveSummary {
  /** Главная строка: что произошло и куда идти дальше. */
  title: string;
  /** success — вмешательства не требуется; warning — что-то осталось руками. */
  tone: 'success' | 'warning';
  /** Ровно то, что владельцу нужно доделать самому. Пусто, когда всё чисто. */
  warnings: string[];
}

export function summarizeDomainMove(report: DomainMoveReport): DomainMoveSummary {
  const parts: string[] = [];

  if (report.panelMoved && report.panelDomain) {
    parts.push(`Панель переехала на https://${report.panelDomain} — войдите там.`);
  } else if (report.panelDomain) {
    parts.push(`Домен платформы обновлён. Панель осталась на https://${report.panelDomain}.`);
  } else {
    // Домена у панели нет (голый IP / не задан) — ссылку выдумывать нельзя.
    parts.push('Домен платформы обновлён. У панели нет HTTPS-адреса.');
  }

  if (report.portal.updated > 0) {
    parts.push(`Адрес сайта обновлён у ${report.portal.updated} кл. CMS-портала.`);
  }

  const warnings: string[] = [];

  /**
   * Единственное, что панель физически не может сделать за владельца: завести
   * запись у регистратора. Зона сервера переехала в базе и в конфиге Caddy —
   * но пока wildcard не заведён, сайты этого сервера не резолвятся вообще,
   * либо (что хуже) их подбирает wildcard уровнем выше и отдаёт чужой сервер.
   */
  for (const zone of report.serverZones ?? []) {
    warnings.push(
      `Сервер «${zone.serverName}»: зона ${zone.from} → ${zone.to}. Заведите в DNS запись ` +
        `A, имя *.${zone.to}, значение ${zone.ip ?? 'IP этого сервера'} — до этого его сайты не откроются.`,
    );
  }

  for (const failure of report.caddyFailed) {
    warnings.push(
      `Серверу ${failure.serverId} не применился конфиг Caddy: ${failure.error}. ` +
        'Его сайты пока отвечают на прежних адресах — повторите сохранение или задеплойте любой проект на нём.',
    );
  }

  if (report.caddySkipped) warnings.push(report.caddySkipped);

  // CMS_NOT_ENABLED — не поломка, а «портала на этой установке нет вообще»
  // (server/src/services/cms-service.ts, portalAdminFetch). Предупреждать о нём
  // значит ругаться на каждого владельца, который CMS никогда не включал.
  if (report.portal.unavailable && report.portal.unavailable !== 'CMS_NOT_ENABLED') {
    warnings.push(
      'CMS-портал недоступен, адреса сайтов у его клиентов не обновлены — включите портал ' +
        'на вкладке CMS и сохраните домен ещё раз, иначе редактор будет открывать старый адрес.',
    );
  }

  // ROADMAP §8.0: вебхук GitHub App панель переводит сама — здесь только
  // рассказать, получилось ли.
  if (report.githubAppWebhook) {
    const webhook = summarizeGithubAppWebhook(report.githubAppWebhook);
    if (webhook.line) parts.push(webhook.line);
    warnings.push(...webhook.warnings);
  }

  if (report.portal.failed.length > 0) {
    warnings.push(
      `Не удалось обновить адрес сайта у ${report.portal.failed.length} кл. CMS-портала — ` +
        'сохраните домен ещё раз.',
    );
  }

  return {
    title: parts.join(' '),
    tone: warnings.length > 0 ? 'warning' : 'success',
    warnings,
  };
}

export interface GithubAppWebhookSummary {
  /** Что панель сделала сама — в главную строку тоста. null — рассказывать нечего. */
  line: string | null;
  /** Что осталось владельцу. Пусто — вмешательства не нужно. */
  warnings: string[];
}

/**
 * Исход сверки вебхука GitHub App — в слова для владельца (ROADMAP §8.0).
 *
 * Общий для двух мест, где меняется домен: смена домена платформы (отчёт
 * `domainMove`) и смена одного адреса панели (поле `githubAppWebhook` ответа).
 * На втором вебхук в 203.31.40.195 и сломался: там о GitHub App не говорилось
 * вовсе.
 */
export function summarizeGithubAppWebhook(sync: GithubAppWebhookSync): GithubAppWebhookSummary {
  const warnings: string[] = [];
  let line: string | null = null;

  if (sync.status === 'updated') {
    // Адреса callback и setup через API не меняются — но нужны они только при
    // переустановке App, не автодеплою. Сказать об этом строкой, а не
    // предупреждением: делать сейчас ничего не нужно.
    line =
      `Вебхук GitHub App переведён на ${sync.to}. Адреса callback и setup в настройках ` +
      'App на GitHub остались прежними — они понадобятся только при переустановке App.';
  } else if (sync.status === 'failed') {
    warnings.push(
      `Вебхук GitHub App не удалось перевести автоматически (${sync.error}). Откройте ` +
        `настройки App на GitHub и впишите в поле Webhook URL адрес ${sync.to}, секрет ` +
        'не трогайте. Пока это не сделано, автодеплой по push не работает.',
    );
  }

  if ((sync.status === 'updated' || sync.status === 'unchanged') && sync.mtlsBlocked) {
    warnings.push(
      'Включён mTLS панели: GitHub не предъявит клиентский сертификат, и вебхуки App ' +
        'до панели не дойдут — автодеплой по push не работает, пока mTLS включён.',
    );
  }

  return { line, warnings };
}
