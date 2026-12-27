import type { DbClient } from '@fd/db';
import type { GithubAppWebhookSync } from '@fd/shared';
import { panelDomainSite } from './caddy-service.js';
import { isPanelMtlsActive } from './mtls-service.js';
import { syncGithubAppWebhookUrl } from './github-app-service.js';
import { recordAudit, AUDIT_EVENTS, type AuditContext } from './audit-service.js';

/**
 * Адрес вебхука GitHub App вслед за доменом панели (ROADMAP §8.0) — то, что
 * вокруг чистой сверки из `github-app-service.ts`: откуда взять домен, куда
 * записать след, когда звать.
 *
 * Отдельный модуль, чтобы `github-app-service.ts` не тянул `caddy-service.ts`
 * ради одной функции `panelDomainSite`: сервис App импортируют маршруты,
 * креды и пайплайн, и лишнее ребро в графе рано или поздно замкнулось бы.
 */

/** Кто запросил сверку — для аудита. Сверка при старте актора не имеет. */
type Actor = Pick<AuditContext, 'userId' | 'username' | 'ip'>;

/**
 * Свериться, при расхождении поправить, об исходе рассказать журналу и аудиту.
 *
 * Домен берётся у `panelDomainSite` — у того же источника, из которого Caddy
 * строит маршрут панели. Вычисли мы его здесь заново, вебхук и маршрут могли
 * бы разойтись ровно так, как разошлись в инциденте.
 */
export async function reconcileGithubAppWebhook(
  db: DbClient,
  via: 'domain-change' | 'startup',
  actor: Actor = {},
): Promise<GithubAppWebhookSync> {
  const result = await syncGithubAppWebhookUrl(db, {
    panelDomain: panelDomainSite(db)?.domain ?? null,
    mtlsActive: isPanelMtlsActive(db),
  });

  if (result.status === 'updated') {
    console.warn(`[github-app] webhook moved: ${result.from || '—'} → ${result.to} (${via})`);
    recordAudit(db, {
      event: AUDIT_EVENTS.githubAppWebhookUpdated,
      userId: actor.userId ?? null,
      username: actor.username ?? 'system',
      ip: actor.ip ?? null,
      details: { from: result.from, to: result.to, via },
    });
  } else if (result.status === 'failed') {
    // warn, а не log: вебхук, возможно, смотрит в никуда, и автодеплой по
    // push стоит. Это ровно та строка, которой не хватало в инциденте.
    console.warn(
      `[github-app] webhook NOT moved to ${result.to} (${via}): ${result.error} — ` +
        'поправьте Webhook URL в настройках App на GitHub вручную',
    );
  }

  if ((result.status === 'updated' || result.status === 'unchanged') && result.mtlsBlocked) {
    console.warn(
      '[github-app] mTLS панели включён: GitHub не предъявит клиентский сертификат, ' +
        'и вебхуки App до панели не дойдут — автодеплой по push работать не будет',
    );
  }

  return result;
}

/**
 * Задержка разовой сверки при старте. Минута — чтобы Caddy успел поднять
 * маршрут и сертификат панели: переводить вебхук на адрес, который ещё не
 * отвечает, значит подарить GitHub пару проваленных доставок, а повторять их
 * сам он не станет.
 */
const STARTUP_SYNC_DELAY_MS = 60_000;

/**
 * Разовая сверка при старте панели.
 *
 * Ради установок, которые УЖЕ сломаны: домен панели там сменили раньше, чем
 * панель научилась тащить вебхук за собой, и сменили, возможно, путём, где
 * про App никто не спрашивал (правка одного адреса панели). Обновились — и
 * вебхук починился сам, без единого действия владельца.
 *
 * Разовая, а не периодическая: домен меняется только через настройки, где
 * сверка уже стоит. Ежечасный опрос GitHub ради значения, которое у нас же
 * и лежит, — трата лимита на ничего.
 */
export function scheduleGithubAppWebhookSync(db: DbClient): void {
  const timer = setTimeout(() => {
    void reconcileGithubAppWebhook(db, 'startup').catch(() => {
      // Сверка сама не бросает; это страховка от чужого бага. Старт панели
      // от GitHub зависеть не должен.
    });
  }, STARTUP_SYNC_DELAY_MS);
  timer.unref();
}
