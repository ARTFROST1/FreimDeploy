import { Hono, type Context } from 'hono';
import { z } from 'zod/v3';
import { timingSafeEqual } from 'node:crypto';
import { zValidator } from '../lib/validator.js';
import { eq, ne } from 'drizzle-orm';
import { servers, type DbClient } from '@fd/db';
import { BRAND_NAME, type GithubAppWebhookSync } from '@fd/shared';
import { parseWhitelist, ipAllowed, getClientIp } from '../middleware/ip-whitelist.js';
import {
  setupSchema,
  changePasswordSchema,
  totpEnableSchema,
  totpDisableSchema,
  mtlsToggleSchema,
  sanitizeToken,
  PORT_RANGE_START,
  PORT_RANGE_END,
  GITHUB_ONBOARDING_STATES,
} from '@fd/shared';
import { hashPassword, verifyPassword, generateSecret } from '../lib/crypto.js';
import { setSessionCookie, shouldUseSecureCookie } from './auth.js';
import {
  beginTotpSetup,
  disableTotp,
  enableTotp,
  getTotpStatus,
} from '../services/totp-service.js';
import {
  failuresSinceLastSuccess,
  getLockStatus,
  listRecentAttempts,
} from '../services/login-attempt-service.js';
import {
  getMtlsStatus,
  setMtlsEnabled,
  armMtlsTrial,
  clearMtlsTrial,
  hasPendingMtlsTrial,
} from '../services/mtls-service.js';
import {
  createSession,
  revokeSessionsForUser,
  pruneExpiredSessions,
} from '../services/session-service.js';
import { requirePermission, requireUser } from '../middleware/permissions.js';
import { ensureOwnerUser, getUserById, setUserPasswordHash } from '../services/user-service.js';
import { recordAudit, AUDIT_EVENTS } from '../services/audit-service.js';
import {
  setSetting,
  setEncryptedSetting,
  getAllSettings,
  isSetupCompleted,
  getSetting,
  getDecryptedSetting,
  setGithubPatExpiry,
  getGithubPatExpiry,
  setGithubPatValid,
  getGithubPatValid,
  getGithubPat,
  deleteSetting,
  MASKED_VALUE,
  setGithubOnboarding,
} from '../services/settings-service.js';
import { getGithubAppStatus } from '../services/github-app-service.js';
import { reconcileGithubAppWebhook } from '../services/github-app-webhook-sync.js';
import {
  sendTelegramMessage,
  sendDeployWebhook,
  TELEGRAM_TOKEN_SETTING_KEY,
  TELEGRAM_CHAT_ID_SETTING_KEY,
  WEBHOOK_URL_SETTING_KEY,
} from '../services/notify-service.js';
import { validateGithubToken } from '../services/git-service.js';
import { verifyDns, getServerIp } from '../services/proxy-service.js';
import {
  applyServerCaddyConfig,
  suggestAdminDomain,
  panelDomainSite,
} from '../services/caddy-service.js';
import { getLocalServer } from '../services/project-service.js';
import { makePrivateKeyResolver } from '../services/ssh-key-service.js';
import { platformDomainConflicts, serverZoneMoves } from '../services/address-registry.js';
import { syncPortalSiteUrls, type PortalSiteUrlSync } from '../services/cms-service.js';

type Env = {
  Variables: {
    db: DbClient;
  };
};

// Task П7: notify_telegram_token and notify_webhook_url both commonly embed
// a bearer credential (a Telegram bot token in the URL path the panel builds
// at call time, a webhook URL's own path/query token) — same reasoning as
// github_pat, encrypted at rest via setEncryptedSetting below.
// notify_telegram_chat_id is not a secret (a numeric Telegram chat id has no
// bearer value on its own), so it stays plain like admin_domain/server_name.
const SENSITIVE_KEYS = new Set([
  'github_pat',
  'session_secret',
  'notify_telegram_token',
  'notify_webhook_url',
]);

const app = new Hono<Env>();

/**
 * Итог попытки применить конфиг Caddy. Три состояния, а не «строка или null»:
 * раньше `null` означал одновременно «всё применилось» и «локального сервера в
 * базе нет, делать было нечего» (QA F-18). Мастер настройки на этом молчал
 * одинаково в обоих случаях, хотя во втором панель на домене НЕ поднялась и
 * владельцу надо об этом сказать.
 */
type PanelDomainResult =
  | { status: 'applied' }
  | { status: 'skipped'; reason: string }
  | { status: 'failed'; error: string };

/**
 * Re-render the local server's Caddy config so the panel is actually served on
 * its domain. Also (re-)applies the client-CMS portal's `cms.<platform_domain>`
 * route (caddy-service.ts: portalDomainSite) — both live in the same rendered
 * config, so a platform-domain change here takes effect for the portal
 * immediately, with no separate step. Returns an error instead of throwing: a
 * Caddy that is down (or DNS that does not resolve yet) must never block setup
 * or a settings save — the domain is stored either way and re-applied on the
 * next save.
 */
async function applyPanelDomain(db: DbClient): Promise<PanelDomainResult> {
  const local = getLocalServer(db);
  if (!local) {
    return {
      status: 'skipped',
      reason:
        'В базе нет локального сервера, поэтому конфиг Caddy не применялся. Панель осталась доступна только через SSH-туннель на 127.0.0.1.',
    };
  }
  try {
    await applyServerCaddyConfig(db, local.id, makePrivateKeyResolver(db));
    return { status: 'applied' };
  } catch (err) {
    return { status: 'failed', error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Что случилось со всеми выводимыми адресами, когда домен платформы сменился.
 *
 * Смена одного ключа настроек переселяет ТРИ вида адресов сразу — панель,
 * портал и платформенный адрес каждого проекта, — а половина последствий
 * лежит вне базы панели: конфиг Caddy на каждом сервере и хранимая копия
 * `siteUrl` в базе портала. Раньше об этом не сообщалось ничего: ответ был
 * `{updated: true}`, и владелец узнавал о том, что панель осталась на старом
 * адресе, только не найдя её на новом.
 */
interface DomainMoveReport {
  /** Адрес, на котором панель отвечает ПОСЛЕ этого сохранения. */
  panelDomain: string | null;
  /** Панель переехала сама (admin_domain обновлён вслед за доменом платформы). */
  panelMoved: boolean;
  /** Серверы, которым конфиг применить не удалось. */
  caddyFailed: Array<{ serverId: string; error: string }>;
  /** Локального сервера в базе нет — панель осталась на 127.0.0.1. */
  caddySkipped: string | null;
  /** Синхронизация siteUrl клиентов CMS-портала. */
  portal: PortalSiteUrlSync;
  /**
   * Зоны серверов, переехавшие вслед за доменом (PLT-F26). Каждая строка —
   * ещё одна wildcard-запись, которую владельцу надо завести у регистратора,
   * и панель обязана назвать её сама: не назовёт — сайты этого сервера
   * останутся без DNS, а выглядеть это будет как «домен сменился, но половина
   * парка не открывается».
   */
  serverZones: Array<{ serverName: string; from: string; to: string; ip: string | null }>;
  /**
   * Вебхук GitHub App вслед за доменом (ROADMAP §8.0). `buildAppManifest`
   * зашивает адрес вебхука в App при создании; до §8.0 здесь стоял лишь флаг
   * «App есть» и совет поменять адрес руками — совет, который легко не
   * прочитать, а на пути «сменили только адрес панели» он не показывался
   * вовсе (так и сломалось на 203.31.40.195). Теперь панель переводит вебхук
   * сама (`reconcileGithubAppWebhook`), а здесь — исход; фразу для владельца
   * собирает `ui/src/lib/domain-move.ts`.
   */
  githubAppWebhook: GithubAppWebhookSync;
}

/**
 * Переселяет адрес панели вслед за доменом платформы — но только если он был
 * ВЫВЕДЕН из старого домена.
 *
 * Мастер настройки ставит панель на `frostdeploy.<апекс>` (QA F-17), а страница
 * настроек показывала под полем ввода «Получатся адреса: панель
 * frostdeploy.<новый>…» — и не переселяла её: `PUT /` писал ровно присланный
 * ключ. Панель обещала переезд, которого не происходило.
 *
 * Обратная ошибка опаснее: если владелец увёл панель на адрес, к домену
 * платформы отношения не имеющий, молчаливый перенос снял бы её с выбранного
 * человеком адреса — и узнал бы он об этом, потеряв доступ. Поэтому переносим
 * ровно три случая: адрес не задан вовсе, адрес равен `suggestAdminDomain` от
 * старого домена, адрес равен самому старому домену.
 *
 * Явно присланный в том же запросе `admin_domain` всегда побеждает.
 */
function movePanelDomain(
  db: DbClient,
  previousPlatform: string,
  nextPlatform: string,
  adminDomainSentExplicitly: boolean,
): boolean {
  if (adminDomainSentExplicitly) return false;

  const suggested = suggestAdminDomain(nextPlatform);
  if (!suggested) return false; // голый IP / мусор — выводить нечего

  const current = (getSetting(db, 'admin_domain') ?? '').trim().toLowerCase();
  const previous = previousPlatform.trim().toLowerCase();
  const derived =
    !current ||
    current === (suggestAdminDomain(previous) ?? '').toLowerCase() ||
    current === previous;
  if (!derived) return false;
  if (current === suggested.toLowerCase()) return false;

  setSetting(db, 'admin_domain', suggested);
  return true;
}

/**
 * Перекатывает конфиг Caddy на КАЖДОМ сервере, локальный первым.
 *
 * Платформенный адрес выводится из домена платформы (`<имя>.<домен>`), поэтому
 * смена домена меняет множество адресов на каждом сервере, а не только на том,
 * где живёт панель. `applyPanelDomain` ниже обходил только локальный, и на
 * удалённом оставался маршрут, которого больше нет в базе, — ровно то, что
 * запрещает инвариант «конфиг Caddy — чистая функция БД» (docs/DOMAINS.md,
 * «The invariant»). Увидеть это из панели было нечем: протухший маршрут
 * продолжает отвечать, пока какое-нибудь постороннее действие не перерендерит
 * конфиг.
 *
 * Локальный первым, потому что на нём панель и портал: если дальше что-то
 * упадёт, владелец хотя бы окажется на новом адресе панели. Сбой на одном
 * сервере не отменяет остальные и не отменяет саму смену домена — домен уже
 * записан и остаётся источником правды, а применение догоняется следующим
 * сохранением или деплоем.
 *
 * `disabled`-серверы пропускаются, гостевые отсеет сам applyServerCaddyConfig.
 */
async function applyAllServersCaddyConfig(db: DbClient): Promise<{
  failed: Array<{ serverId: string; error: string }>;
  skipped: string | null;
}> {
  const local = getLocalServer(db);
  const rows = db
    .select({ id: servers.id })
    .from(servers)
    .where(ne(servers.status, 'disabled'))
    .all();

  const ordered = local
    ? [local.id, ...rows.map((r) => r.id).filter((id) => id !== local.id)]
    : rows.map((r) => r.id);

  const resolver = makePrivateKeyResolver(db);
  const failed: Array<{ serverId: string; error: string }> = [];
  for (const serverId of ordered) {
    try {
      await applyServerCaddyConfig(db, serverId, resolver);
    } catch (err) {
      failed.push({ serverId, error: err instanceof Error ? err.message : String(err) });
    }
  }

  return {
    failed,
    skipped: local
      ? null
      : 'В базе нет локального сервера, поэтому панель осталась доступна только через SSH-туннель на 127.0.0.1.',
  };
}

app.post('/setup', zValidator('json', setupSchema), async (c) => {
  const db = c.get('db');

  if (isSetupCompleted(db)) {
    return c.json(
      { success: false, error: { code: 'CONFLICT', message: 'Setup already completed' } },
      409,
    );
  }

  const { password, githubPat, platformDomain, setupToken } = c.req.valid('json');

  // Gate the ONE unauthenticated privileged endpoint in the product.
  //
  // `isSetupCompleted` alone is not a control: between `systemctl start` and the
  // operator opening the wizard — minutes, or days on a pre-provisioned box —
  // anyone who reaches the port sees `setup-status: {completed:false}` and can
  // POST here to become admin, receiving the session cookie in the response.
  // The installer writes a 256-bit token to the root-created 0600 environment
  // file and shows it once in its terminal banner. Network locality is never
  // authorization: tenant workloads share this host and can connect to the
  // panel's loopback listener.
  const expectedToken = process.env.SETUP_TOKEN;
  const provided = setupToken ?? '';
  const a = Buffer.from(provided);
  const b = Buffer.from(expectedToken ?? '');
  if (!expectedToken || a.length !== b.length || !timingSafeEqual(a, b)) {
    return c.json(
      {
        success: false,
        error: {
          code: 'SETUP_TOKEN_INVALID',
          message:
            'Неверный токен установки. Скопируйте его из финального сообщения установщика или из /opt/frostdeploy/.env на сервере.',
        },
      },
      403,
    );
  }

  // 0. Если токен прислан — проверить его у GitHub ДО того, как что-либо
  //    записано (QA F-07). Спека 2026-09-06 сделала githubPat необязательным:
  //    манифест-поток GitHub App физически не работает с 127.0.0.1:9000 (см.
  //    PANEL_DOMAIN_REQUIRED в routes/github-app.ts), поэтому большинство
  //    установок проходят мастер вовсе без GitHub и подключают его позже, на
  //    домене. PAT остаётся запасным путём для тех, кто хочет подключить его
  //    сразу — тогда проверка и отказ работают в точности как раньше.
  //
  // Схема проверяла только префикс, поэтому выдуманный `ghp_0000…` проходил
  // мастер целиком, а отказ вылезал потом — на первом обращении к репозиторию,
  // в совершенно другом месте панели и без всякой связи с настройкой. На
  // странице настроек (PUT /) живой токен проверяется запросом к GitHub уже
  // давно; мастер повторяет ту же проверку.
  //
  // Отличие от PUT /: там негодный токен всё равно сохраняется (админ чинит уже
  // настроенную установку и может дописать его следующим действием), здесь —
  // отказ. Настройка выполняется один раз, и завершить её с заведомо мёртвым
  // токеном значит отдать владельцу панель, которая не умеет главное.
  let patCheck: Awaited<ReturnType<typeof validateGithubToken>> | undefined;
  if (githubPat !== undefined) {
    patCheck = await validateGithubToken(githubPat);
    if (!patCheck.valid) {
      return c.json(
        {
          success: false,
          error: {
            code: 'GITHUB_TOKEN_INVALID',
            message:
              patCheck.status === 401 || patCheck.status === 403
                ? 'GitHub отверг токен. Проверьте, что он не истёк, не отозван и скопирован целиком.'
                : `Не удалось проверить токен у GitHub (ответ ${patCheck.status}). Проверьте, что у сервера есть доступ в интернет, и повторите.`,
          },
        },
        400,
      );
    }
  }

  // 1. Hash and store admin password.
  //
  // Two places on purpose (task П4): the `owner` row is what the panel reads,
  // `settings.admin_password_hash` is the rollback shadow a pre-wave build would
  // read. Migration 0027 backfills the row from the setting on an EXISTING
  // install; a fresh one runs migrations on boot before this line ever runs, so
  // the wizard creates the row itself.
  const passwordHash = await hashPassword(password);

  // 2. Generate the session secret before entering the synchronous SQLite
  // transaction. The transaction rechecks setup_completed, so concurrent
  // requests that both knew the bootstrap token cannot both consume it.
  const sessionSecret = generateSecret();

  // 4.1 Адрес самой панели — обязательно ОТДЕЛЬНЫЙ от платформенного (QA F-17).
  //
  // Раньше мастер писал только platform_domain, а panelDomainSite() при пустом
  // admin_domain брал его как есть. Для апексного домена это значило, что панель
  // занимала сам апекс, а renderCaddyConfig вдобавок вешал на апекс канонический
  // редирект www→apex — отсюда и взялся сертификат на `www.obrazz-ai.ru`,
  // которого никто не просил (см. isApexDomain в pipeline/caddy-config.ts).
  // Итого мастер съедал апекс и www, задуманные под лендинг владельца, и жёг
  // выпуски Let's Encrypt (5 повторов одного набора имён в неделю).
  //
  // suggestAdminDomain даёт ровно то, что страница настроек предлагала руками:
  // апекс → frostdeploy.<апекс>, уже поддомен → он сам. Null (домена нет или
  // введён голый IP) — не пишем ничего, панель остаётся на 127.0.0.1:9000.
  const adminDomain = suggestAdminDomain(platformDomain);
  const owner = db.transaction((tx) => {
    if (isSetupCompleted(tx as DbClient)) return null;

    setSetting(tx as DbClient, 'admin_password_hash', passwordHash);
    const claimedOwner = ensureOwnerUser(tx as DbClient, passwordHash);
    setSetting(tx as DbClient, 'session_secret', sessionSecret);

    if (githubPat !== undefined && patCheck) {
      setEncryptedSetting(tx as DbClient, 'github_pat', githubPat);
      setGithubPatExpiry(tx as DbClient, patCheck.expiresAt);
      setGithubPatValid(tx as DbClient, true);
      setGithubOnboarding(tx as DbClient, 'done');
    } else {
      setGithubOnboarding(tx as DbClient, 'pending');
    }

    setSetting(tx as DbClient, 'platform_domain', platformDomain);
    if (adminDomain) setSetting(tx as DbClient, 'admin_domain', adminDomain);
    setSetting(tx as DbClient, 'port_range_start', String(PORT_RANGE_START));
    setSetting(tx as DbClient, 'port_range_end', String(PORT_RANGE_END));

    // This is the atomic consumption marker for SETUP_TOKEN. The environment
    // value can remain for recovery/diagnostics, but can never authorize setup
    // again once this transaction commits.
    setSetting(tx as DbClient, 'setup_completed', 'true');
    return claimedOwner;
  });

  if (!owner) {
    return c.json(
      { success: false, error: { code: 'CONFLICT', message: 'Setup already completed' } },
      409,
    );
  }

  // 5.5 Serve the panel on the domain the user just entered. Without this the
  // wizard stored the domain but never told Caddy, so the panel stayed on
  // IP:PORT and the admin had to re-save the domain in Settings to "activate"
  // it — the domain step looked broken.
  const caddy = await applyPanelDomain(db);

  // 6. Auto-login with a real DB-backed session (AUDIT T2.1)
  const { token, maxAgeSec } = createSession(db, {
    userId: owner.id,
    userAgent: c.req.header('user-agent') ?? null,
    ip: getClientIp(c),
  });
  setSessionCookie(c, token, maxAgeSec);

  // 7. Всё, что нужно финальному экрану мастера (QA F-18): куда переезжать,
  // получилось ли поднять панель на домене и что именно пошло не так, если нет.
  // Раньше ответ был `{setup:true}` плюс молчаливый caddyError, и владелец
  // оставался на http://127.0.0.1:9000, не зная, что панель уже живёт на HTTPS.
  return c.json({
    success: true,
    data: {
      setup: true,
      panelDomain: adminDomain,
      panelUrl: adminDomain ? `https://${adminDomain}` : null,
      portalDomain: adminDomain ? `cms.${platformDomain}` : null,
      caddyApplied: caddy.status === 'applied',
      caddyError: caddy.status === 'failed' ? caddy.error : null,
      caddySkipped: caddy.status === 'skipped' ? caddy.reason : null,
    },
  });
});

app.get('/', requirePermission('view'), (c) => {
  const db = c.get('db');
  const allSettings = getAllSettings(db);
  return c.json({ success: true, data: allSettings });
});

app.get('/setup-status', (c) => {
  const db = c.get('db');
  const completed = isSetupCompleted(db);
  return c.json({ success: true, data: { completed } });
});

// --- Panel IP whitelist ---

// Must use the SAME un-spoofable source as ipWhitelistMiddleware, otherwise the
// self-lockout guard and enforcement can disagree and the admin gets locked
// out (doc/AUDIT T2.5).
function requestIp(c: Context<Env>): string {
  return getClientIp(c).replace(/^::ffff:/, '');
}

app.get('/ip-whitelist', requirePermission('manage_settings'), (c) => {
  const db = c.get('db');
  return c.json({
    success: true,
    data: {
      list: parseWhitelist(getSetting(db, 'panel_ip_whitelist')),
      yourIp: requestIp(c),
    },
  });
});

const ipWhitelistSchema = z.object({ list: z.array(z.string().trim()).max(100) });

app.put(
  '/ip-whitelist',
  requirePermission('manage_settings'),
  zValidator('json', ipWhitelistSchema),
  (c) => {
    const db = c.get('db');
    const list = c.req.valid('json').list.filter(Boolean);
    const yourIp = requestIp(c);

    // Self-lockout guard: a non-empty list that excludes the caller would lock
    // the panel out of the very browser saving it.
    if (list.length > 0 && !ipAllowed(yourIp, list)) {
      return c.json(
        {
          success: false,
          error: {
            code: 'BAD_REQUEST',
            message: `Список не включает твой текущий IP (${yourIp}) — ты заблокируешь сам себя. Добавь его или очисти список.`,
          },
        },
        400,
      );
    }

    setSetting(db, 'panel_ip_whitelist', list.join('\n'));
    return c.json({ success: true, data: { list, yourIp } });
  },
);

const ALLOWED_SETTINGS_KEYS = [
  'platform_domain',
  'server_name',
  'github_pat',
  'port_range_start',
  'port_range_end',
  'admin_domain',
  // Task П7 — deploy notifications. Routed through this general PUT / rather
  // than a bespoke endpoint (unlike backups.ts's /alerts/config) so
  // settings.changed audit logging below is free instead of duplicated;
  // the mask-round-trip convention that PUT lacks is handled client-side
  // instead (the UI never resubmits the masked placeholder — see
  // ui/src/pages/platform-settings.tsx's NotifySection, same pattern as
  // GitHubSection's PAT field just above).
  'notify_telegram_token',
  'notify_telegram_chat_id',
  'notify_webhook_url',
  'notify_on_deploy_success',
  'notify_on_deploy_failed',
  // Task 3 — онбординг GitHub App. Проверка значения не ограничена общей
  // `z.string()` — override enum'ом ниже ловит произвольную строку, а не
  // только эти три состояния. Минор ревью task-6: комментарий раньше
  // утверждал, что сюда допускается только `dismissed`, — неверно: enum
  // пропускает все три, и клиент реально шлёт не только «отпустить» экран
  // (welcome-github.tsx), но и `done` — ветка самоисцеления при
  // подтверждённой установке (`selfHealMutation`) и «Проверить снова»
  // (`checkAgainMutation`) шлют его отсюда же, тем же `PUT /`. `pending`
  // сюда с клиента не приходит НИКОГДА (пишет его только `POST /setup`), но
  // схема этого не проверяет — отсекать его enum'ом жёстче было бы лишней
  // связанностью между схемой и тем, кто её вызывает.
  'github_onboarding',
  // Спека 2026-09-07 (самообновление панели): тумблер автообновления в
  // ночное окно. `true`/`false`, как `notify_on_deploy_*` — ключа нет,
  // значит выключено.
  'self_update_auto_enabled',
] as const;

const updateSettingsSchema = z.object({
  ...(Object.fromEntries(
    ALLOWED_SETTINGS_KEYS.map((key) => [key, z.string().optional()]),
  ) as Record<(typeof ALLOWED_SETTINGS_KEYS)[number], z.ZodOptional<z.ZodString>>),
  // Override: только три состояния онбординга, а не произвольная строка —
  // невалидное значение обязано провалить всю валидацию (400), а не
  // записаться как есть.
  github_onboarding: z.enum(GITHUB_ONBOARDING_STATES).optional(),
  self_update_auto_enabled: z.enum(['true', 'false']).optional(),
});

app.put(
  '/',
  requirePermission('manage_settings'),
  zValidator('json', updateSettingsSchema),
  async (c) => {
    const db = c.get('db');
    const body = c.req.valid('json');

    /**
     * Смена домена платформы проверяется ДО первой записи.
     *
     * Домен платформы переселяет платформенный адрес каждого проекта разом, и
     * любой из них может приземлиться на имя, которое в новой зоне уже занято
     * чужим привязанным доменом. Дедупликация в `collectServerSites` схлопывает
     * такой дубль (защита в глубину), но сайт при этом молча остаётся без
     * адреса. Отказ с перечислением конфликтов честнее: владелец видит, что
     * именно отвязать или переименовать.
     */
    const previousPlatform = getSetting(db, 'platform_domain') ?? '';
    /**
     * Адрес панели ДО сохранения — чтобы сверять вебхук GitHub App, только
     * когда адрес правда сменился. Путь «сменили адрес панели» срабатывает и
     * на повторную отправку того же значения, а сверка — это поход в GitHub:
     * на каждом сохранении формы он стоил бы секунды, а при лежащем GitHub
     * держал бы спиннер до таймаута.
     */
    const panelDomainBefore = panelDomainSite(db)?.domain ?? null;
    const platformChanging =
      body.platform_domain !== undefined &&
      body.platform_domain.trim().toLowerCase() !== previousPlatform.trim().toLowerCase();

    /**
     * Снимок переездов считается ДО записи настройки: `serverZoneMoves`
     * сравнивает зону каждого сервера со СТАРЫМ общим доменом, а после записи
     * старого значения уже нет и все переезды выглядели бы как «никуда».
     */
    const zoneMoves = platformChanging ? serverZoneMoves(db, body.platform_domain!) : [];

    if (platformChanging) {
      const conflicts = platformDomainConflicts(db, body.platform_domain!);
      if (conflicts.length > 0) {
        return c.json(
          {
            success: false,
            error: {
              code: 'PLATFORM_DOMAIN_CONFLICT',
              message:
                'Домен не изменён: платформенные адреса этих проектов в новой зоне уже заняты. ' +
                conflicts.map((cf) => `${cf.address} — ${cf.owner.reason}`).join(' '),
              conflicts,
            },
          },
          409,
        );
      }
    }

    /**
     * QA F-9. Three distinct meanings the PAT field can carry, which the write
     * loop below used to collapse into one:
     *
     * - the MASK that `GET /api/settings` hands out → "leave it alone". The
     *   convention was client-side only; a client that round-trips the settings
     *   object would have overwritten the real secret with `••••••••`.
     * - the empty string → "remove the stored token" (previously it wrote an
     *   empty encrypted row, which `getGithubPat` then reported as "no token"
     *   while the row lingered — and the response claimed `valid: false`, i.e.
     *   "GitHub rejected your token", for a field the owner had just cleared).
     * - anything else → a new token to store and validate.
     */
    const patSubmission =
      body.github_pat === undefined
        ? 'absent'
        : body.github_pat === MASKED_VALUE
          ? 'masked'
          : sanitizeToken(body.github_pat) === ''
            ? 'clear'
            : 'set';

    for (const [key, rawValue] of Object.entries(body)) {
      if (rawValue === undefined) continue;
      if (key === 'github_pat') {
        if (patSubmission === 'masked') continue;
        if (patSubmission === 'clear') {
          deleteSetting(db, key);
          continue;
        }
      }
      // A token pasted here goes straight into an Authorization header later, so
      // it gets the same cleaning the setup wizard's schema applies.
      const value = key === 'github_pat' ? sanitizeToken(rawValue) : rawValue;
      if (SENSITIVE_KEYS.has(key)) {
        setEncryptedSetting(db, key, value);
      } else {
        setSetting(db, key, value);
      }
    }

    /**
     * Домен платформы сменился — переселяем всё, что из него выводится:
     * адрес панели, конфиг Caddy на каждом сервере, копии `siteUrl` у клиентов
     * портала. Отчёт возвращается вместо исключения: домен уже записан и он
     * источник правды, а всё остальное догоняет — падать здесь значило бы
     * оставить владельца в состоянии «домен вроде сменился, но что произошло,
     * непонятно».
     */
    let domainMove: DomainMoveReport | undefined;
    /** Только для пути «сменили адрес панели»; у смены платформы он внутри `domainMove`. */
    let githubAppWebhook: GithubAppWebhookSync | undefined;
    if (platformChanging) {
      const panelMoved = movePanelDomain(
        db,
        previousPlatform,
        body.platform_domain!,
        body.admin_domain !== undefined,
      );
      /**
       * Зоны добавленных серверов переезжают вслед за общим доменом — иначе
       * панель, портал и сайты главного сервера уезжают на новый домен, а
       * сайты всех остальных молча остаются на старом. Пишется ДО рендера
       * Caddy: конфиг выводится из базы, и порядок здесь — не стилистика.
       */
      const movedZones: DomainMoveReport['serverZones'] = [];
      for (const move of zoneMoves) {
        // Сервер без своего домена ехать не должен: он и так живёт на общей
        // настройке, которая уже обновлена, — запись сделала бы производное
        // значение явным и заморозила бы его на будущее.
        if (!move.explicit) continue;
        db.update(servers)
          .set({ platformDomain: move.to })
          .where(eq(servers.id, move.serverId))
          .run();
        const ip =
          db
            .select({ ip: servers.publicIp })
            .from(servers)
            .where(eq(servers.id, move.serverId))
            .get()?.ip ?? null;
        movedZones.push({ serverName: move.serverName, from: move.from, to: move.to, ip });
      }

      const caddy = await applyAllServersCaddyConfig(db);
      domainMove = {
        panelDomain: panelDomainSite(db)?.domain ?? null,
        panelMoved,
        serverZones: movedZones,
        caddyFailed: caddy.failed,
        caddySkipped: caddy.skipped,
        // После применения конфига: маршрут `cms.<новый>` уже существует, так
        // что адрес, который получит клиент, ведёт в живой портал.
        portal: await syncPortalSiteUrls(db),
        // После применения конфига Caddy: маршрут панели на новом имени уже
        // существует, и GitHub не получит адрес, который ещё не отвечает.
        githubAppWebhook: await reconcileGithubAppWebhook(db, 'domain-change', {
          userId: requireUser(c).id,
          username: requireUser(c).username,
          ip: getClientIp(c),
        }),
      };
    } else if (body.admin_domain !== undefined || body.platform_domain !== undefined) {
      // Переехал только адрес панели (или домен переслали тем же значением) —
      // маршрут панели живёт исключительно на локальном сервере, удалённые
      // трогать незачем.
      const caddy = await applyPanelDomain(db);
      if (caddy.status === 'failed') {
        return c.json(
          {
            success: false,
            error: {
              code: 'CADDY_ERROR',
              message: `Домен сохранён, но не удалось применить конфиг Caddy: ${caddy.error}`,
            },
          },
          500,
        );
      }
      /**
       * ИМЕННО ЭТОГО ПУТИ не хватало в инциденте 203.31.40.195: там менялся
       * лишь адрес панели (`frostdeploy.freim.work` → `panel.freim.work`), и
       * про GitHub App здесь не было ни слова — ни правки, ни предупреждения.
       * Маршрут панели на новом имени к этой строке уже применён.
       */
      if ((panelDomainSite(db)?.domain ?? null) !== panelDomainBefore) {
        githubAppWebhook = await reconcileGithubAppWebhook(db, 'domain-change', {
          userId: requireUser(c).id,
          username: requireUser(c).username,
          ip: getClientIp(c),
        });
      }
    }

    // A freshly pasted token is checked right away — a live PAT that's dead
    // (expired/revoked) would otherwise sit unnoticed until the first commits
    // fetch failed with a 502 somewhere else in the panel. The token is saved
    // either way (the admin may well be in the middle of fixing it); only the
    // reported validity/expiry reflect the check.
    let githubToken: { valid: boolean; expiresAt: string | null } | undefined;
    let githubPatCleared: true | undefined;
    if (patSubmission === 'clear') {
      // Removed, not rejected: reporting `valid: false` here made the panel say
      // "GitHub отверг токен" about a field the owner had just emptied (F-9).
      setGithubPatExpiry(db, null);
      setGithubPatValid(db, null);
      githubPatCleared = true;
    } else if (patSubmission === 'set') {
      const savedPat = getGithubPat(db);
      if (savedPat) {
        const validation = await validateGithubToken(savedPat);
        setGithubPatExpiry(db, validation.valid ? validation.expiresAt : null);
        setGithubPatValid(db, validation.valid);
        githubToken = { valid: validation.valid, expiresAt: validation.expiresAt };
        // Task 3: this form saves a bad token too (PLT-16 — the admin may be
        // mid-fix and wants the field to hold what they just typed while they
        // go paste a corrected one), so `valid` here is the only signal that
        // GitHub actually accepted it. Onboarding is only allowed to close
        // out to `done` on THAT signal — a token that fails validation must
        // leave `pending` alone, or the owner would land back on the settings
        // page believing GitHub is connected when it is not.
        if (validation.valid) {
          setGithubOnboarding(db, 'done');
        }
      } else {
        // Cleaned away to nothing by sanitizeToken after all (e.g. a value made
        // entirely of characters it strips) — nothing to validate.
        setGithubPatExpiry(db, null);
        setGithubPatValid(db, null);
        githubToken = { valid: false, expiresAt: null };
      }
    }

    // Only the KEYS that changed — a value here would put the GitHub PAT in the
    // audit trail, which is exactly what audit-service's redaction exists to stop.
    const me = requireUser(c);
    recordAudit(db, {
      event: AUDIT_EVENTS.settingsChanged,
      userId: me.id,
      username: me.username,
      ip: getClientIp(c),
      details: {
        keys: Object.keys(body).filter((k) => body[k as keyof typeof body] !== undefined),
      },
    });

    return c.json({
      success: true,
      data: {
        updated: true,
        ...(githubToken && { githubToken }),
        ...(githubPatCleared && { githubPatCleared }),
        ...(domainMove && { domainMove }),
        ...(githubAppWebhook && { githubAppWebhook }),
      },
    });
  },
);

/**
 * POST /notify-test — task П7. Sends a probe message to whichever deploy
 * notification channels are currently configured, so the owner learns a URL
 * or token is wrong right away instead of at the next real failure.
 *
 * Deliberately bypasses `notify_on_deploy_success`/`notify_on_deploy_failed`
 * (unlike `sendDeployNotification`, this endpoint's whole purpose is to test
 * connectivity regardless of what those flags say) and calls the low-level
 * senders directly — same shape as backups.ts's `POST /alerts/test`.
 */
app.post('/notify-test', requirePermission('manage_settings'), async (c) => {
  const db = c.get('db');
  const token = getDecryptedSetting(db, TELEGRAM_TOKEN_SETTING_KEY);
  const chatId = getSetting(db, TELEGRAM_CHAT_ID_SETTING_KEY);
  const webhookUrl = getDecryptedSetting(db, WEBHOOK_URL_SETTING_KEY);

  if (!(token && chatId) && !webhookUrl) {
    return c.json(
      {
        success: false,
        error: { code: 'NOT_CONFIGURED', message: 'Ни один канал оповещений не настроен' },
      },
      400,
    );
  }

  const telegram =
    token && chatId
      ? await sendTelegramMessage(
          token,
          chatId,
          `${BRAND_NAME}: тестовое сообщение — если вы это видите, канал настроен верно.`,
        )
      : null;
  const webhook = webhookUrl
    ? await sendDeployWebhook(webhookUrl, {
        // Named so it can never be mistaken for a real project (same
        // convention as backups.ts's TEST_ALERT).
        projectName: 'ПРОБНОЕ-СООБЩЕНИЕ',
        status: 'success',
        durationMs: 0,
      })
    : null;

  return c.json({ success: true, data: { telegram, webhook } });
});

/**
 * The panel's ONE answer to "can we talk to GitHub at all?" (QA F-7).
 *
 * It used to be `configured: Boolean(pat)`, which was already wrong the day
 * task П3 shipped: an install whose GitHub App is installed on every repository
 * needs no PAT, yet the panel kept announcing GitHub as unconfigured and the
 * banner kept nagging about a token that was deliberately absent.
 *
 * `configured` is now the real combined state — App INSTALLED (created but never
 * installed grants no access, so it doesn't count) OR a PAT present — while
 * `pat`/`app` break it down so the UI can say WHICH credential is in play.
 * `valid`/`expiresAt` stay PAT-only by nature: an installation token is minted
 * fresh per call and has no owner-visible expiry to warn about.
 */
app.get('/github-status', requirePermission('view'), (c) => {
  const db = c.get('db');
  const pat = getGithubPat(db);
  const appStatus = getGithubAppStatus(db);
  return c.json({
    success: true,
    data: {
      configured: Boolean(pat) || appStatus.installed,
      // The stored expiry/validity from the last save-time validation —
      // cheap, no live GitHub call on every panel load. Live validation
      // happens on save (PUT /), where the fresh token is right there anyway.
      expiresAt: pat ? getGithubPatExpiry(db) : null,
      valid: pat ? getGithubPatValid(db) : null,
      pat: { configured: Boolean(pat) },
      app: { configured: appStatus.configured, installed: appStatus.installed },
    },
  });
});

/**
 * GET /github-pat/reveal — decrypt the stored PAT on demand, for the settings
 * field's eye icon (QA F-8: it toggled between the mask and a re-masked copy of
 * the mask, so it could never show anything).
 *
 * Modelled exactly on `GET /api/projects/:id/env/reveal`: one secret, only on
 * an explicit request, gated by the permission that owns the secret
 * (`manage_settings` — the PAT is platform-wide, not per-project) and written
 * to the audit log, because with several accounts on the panel decrypting a
 * stored credential has to leave a trace. The VALUE never touches the log.
 */
app.get('/github-pat/reveal', requirePermission('manage_settings'), (c) => {
  const db = c.get('db');
  const pat = getGithubPat(db);
  if (!pat) {
    return c.json(
      { success: false, error: { code: 'NOT_FOUND', message: 'GitHub-токен не задан' } },
      404,
    );
  }

  const me = requireUser(c);
  recordAudit(db, {
    event: AUDIT_EVENTS.githubPatRevealed,
    userId: me.id,
    username: me.username,
    ip: getClientIp(c),
    details: {},
  });

  return c.json({ success: true, data: { value: pat } });
});

/**
 * Change YOUR OWN password (task П4 — it used to be "the" password).
 *
 * No permission gate on purpose: every account, operator included, must be able
 * to rotate its own credential. What it cannot do is change anyone else's — that
 * is `POST /api/users/:id/reset-password`, behind `manage_users`.
 */
app.put('/password', zValidator('json', changePasswordSchema), async (c) => {
  const db = c.get('db');
  const me = requireUser(c);
  const { currentPassword, newPassword } = c.req.valid('json');

  const user = getUserById(db, me.id);
  if (!user || !(await verifyPassword(currentPassword, user.passwordHash))) {
    return c.json(
      { success: false, error: { code: 'UNAUTHORIZED', message: 'Current password is incorrect' } },
      401,
    );
  }

  const newHash = await hashPassword(newPassword);
  // Writes the row and, for `owner`, mirrors the legacy settings key — see
  // user-service's `shadowOwnerPassword` for why the mirror must not go stale.
  setUserPasswordHash(db, user.id, newHash);

  // Revoke this ACCOUNT's other sessions (log out its other devices), then
  // re-issue one for the current device so whoever just changed the password
  // stays logged in here (AUDIT T2.1). A stolen cookie from before the change is
  // now dead. Scoped to the account since П4: rotating your own password must
  // not throw everyone else out of the panel mid-deploy.
  revokeSessionsForUser(db, user.id);
  pruneExpiredSessions(db);
  const { token, maxAgeSec } = createSession(db, {
    userId: user.id,
    userAgent: c.req.header('user-agent') ?? null,
    ip: getClientIp(c),
  });
  setSessionCookie(c, token, maxAgeSec);

  recordAudit(db, {
    event: AUDIT_EVENTS.passwordChanged,
    userId: user.id,
    username: user.username,
    ip: getClientIp(c),
    details: { self: true },
  });

  return c.json({ success: true, data: { changed: true } });
});

// --- DNS Records & Verification ---

const IP_REGEX = /^\d{1,3}(\.\d{1,3}){3}$/;

app.get('/dns-records', requirePermission('view'), async (c) => {
  const db = c.get('db');
  const domain = getSetting(db, 'platform_domain');

  if (!domain) {
    return c.json(
      { success: false, error: { code: 'NOT_CONFIGURED', message: 'Platform domain is not set' } },
      400,
    );
  }

  const serverIp = await getServerIp();

  if (IP_REGEX.test(domain)) {
    return c.json({
      success: true,
      data: { domain, serverIp, isDirect: true, records: [] },
    });
  }

  const records: { type: string; name: string; value: string; description: string }[] = [
    { type: 'A', name: '@', value: serverIp, description: 'Основная A-запись' },
  ];

  if (!domain.startsWith('*')) {
    records.push({
      type: 'A',
      name: '*',
      value: serverIp,
      description: 'Wildcard для субдоменов проектов',
    });
  }

  return c.json({
    success: true,
    data: { domain, serverIp, isDirect: false, records },
  });
});

const dnsVerifySchema = z.object({
  domain: z.string().optional(),
});

app.post(
  '/dns-verify',
  requirePermission('manage_settings'),
  zValidator('json', dnsVerifySchema),
  async (c) => {
    const db = c.get('db');
    const { domain: bodyDomain } = c.req.valid('json');
    const domain = bodyDomain || getSetting(db, 'platform_domain');

    if (!domain) {
      return c.json(
        {
          success: false,
          error: {
            code: 'NOT_CONFIGURED',
            message: 'No domain provided and platform domain is not set',
          },
        },
        400,
      );
    }

    if (IP_REGEX.test(domain)) {
      return c.json(
        {
          success: false,
          error: { code: 'INVALID_DOMAIN', message: 'Cannot verify DNS for an IP address' },
        },
        400,
      );
    }

    const serverIp = await getServerIp();
    const result = await verifyDns(domain, serverIp);

    return c.json({
      success: true,
      data: { domain, verified: result.verified, actualIp: result.actualIp, serverIp },
    });
  },
);

app.get('/admin-domain-suggestion', requirePermission('view'), (c) => {
  const db = c.get('db');
  const platformDomain = getSetting(db, 'platform_domain');

  return c.json({
    success: true,
    data: {
      suggestion: suggestAdminDomain(platformDomain),
      // The domain the panel is ACTUALLY served on right now (admin_domain, else
      // the platform domain it falls back to). Lets the UI stop warning "no
      // domain configured" when the platform domain already serves the panel.
      effective: panelDomainSite(db)?.domain ?? null,
    },
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Second factor (TOTP) — see server/src/lib/totp.ts and services/totp-service.ts
//
// All three routes sit behind authMiddleware (the whole /api/settings subtree
// does), so the operator must already be logged in to change their own 2FA.
//
// Since task П4 they operate on the CALLER's own account, not on the install:
// no permission gate, because every account must be able to secure itself, and
// no target parameter, because nobody may enrol or disable a factor for someone
// else — that would be handing out (or removing) a credential behind their back.
// ─────────────────────────────────────────────────────────────────────────────

app.get('/totp', (c) => {
  return c.json({ success: true, data: getTotpStatus(c.get('db'), requireUser(c).id) });
});

/**
 * Begin enrolment. Returns the secret and the otpauth:// URI for the QR code —
 * the ONLY time the secret leaves the server. Does not enable the factor yet.
 */
app.post('/totp/setup', (c) => {
  const db = c.get('db');
  const me = requireUser(c);
  if (getTotpStatus(db, me.id).enabled) {
    return c.json(
      {
        success: false,
        error: {
          code: 'CONFLICT',
          message: 'Двухфакторная аутентификация уже включена. Сначала отключите её.',
        },
      },
      409,
    );
  }
  return c.json({ success: true, data: beginTotpSetup(db, me.id) });
});

/**
 * Confirm enrolment with a live code, then return the one-time recovery codes.
 *
 * Requiring a working code before switching the factor ON is what prevents the
 * classic self-lockout: a mistyped/unsaved QR can never become mandatory.
 */
app.post('/totp/enable', zValidator('json', totpEnableSchema), (c) => {
  const db = c.get('db');
  const me = requireUser(c);
  const { code } = c.req.valid('json');

  const result = enableTotp(db, me.id, code);
  if (!result.ok) {
    return c.json(
      {
        success: false,
        error: {
          code: 'TOTP_INVALID',
          message:
            'Код не подошёл. Проверьте, что время на телефоне синхронизировано, и попробуйте следующий код.',
        },
      },
      400,
    );
  }

  console.warn(`[auth] TOTP enabled for ${me.username}`);
  recordAudit(db, {
    event: AUDIT_EVENTS.totpEnabled,
    userId: me.id,
    username: me.username,
    ip: getClientIp(c),
  });
  // Recovery codes are shown exactly once; only their hashes are stored.
  return c.json({ success: true, data: { enabled: true, recoveryCodes: result.recoveryCodes } });
});

/** Disabling a factor is a downgrade — re-authenticate with the password. */
app.post('/totp/disable', zValidator('json', totpDisableSchema), async (c) => {
  const db = c.get('db');
  const me = requireUser(c);
  const { password } = c.req.valid('json');

  const user = getUserById(db, me.id);
  if (!user || !(await verifyPassword(password, user.passwordHash))) {
    return c.json(
      { success: false, error: { code: 'UNAUTHORIZED', message: 'Неверный пароль' } },
      401,
    );
  }

  disableTotp(db, me.id);
  console.warn(`[auth] TOTP DISABLED for ${me.username}`);
  recordAudit(db, {
    event: AUDIT_EVENTS.totpDisabled,
    userId: me.id,
    username: me.username,
    ip: getClientIp(c),
  });
  return c.json({ success: true, data: { enabled: false } });
});

// ─────────────────────────────────────────────────────────────────────────────
// Client-certificate gate (mTLS) on the panel's domain.
//
// Issuing certificates is NOT here on purpose — that needs the CA private key,
// which must stay out of reach of the web process. See mtls-service.
// ─────────────────────────────────────────────────────────────────────────────

app.get('/mtls', requirePermission('view'), (c) => {
  return c.json({ success: true, data: getMtlsStatus(c.get('db')) });
});

/**
 * Таймер авто-отката испытательного включения (F-10).
 *
 * Процесс-локальный и НАМЕРЕННО не единственная линия обороны: сам факт
 * отката живёт в базе (`getMtlsStatus`'s `active` гаснет по истёкшему окну
 * без всякого таймера), а этот `setTimeout` лишь доводит его до РАБОТАЮЩЕГО
 * Caddy вовремя, не дожидаясь постороннего применения конфига.
 *
 * Ссылка одна: повторное включение перевооружает окно, и два таймера на одно
 * окно означали бы два применения конфига подряд.
 */
let mtlsTrialTimer: ReturnType<typeof setTimeout> | null = null;

function cancelMtlsTrialTimer(): void {
  if (mtlsTrialTimer) clearTimeout(mtlsTrialTimer);
  mtlsTrialTimer = null;
}

/** Тестовый шов: сбросить таймер между кейсами. */
export function __resetMtlsTrialTimer(): void {
  cancelMtlsTrialTimer();
}

function armMtlsTrialTimer(db: DbClient, delayMs: number): void {
  cancelMtlsTrialTimer();
  mtlsTrialTimer = setTimeout(() => {
    mtlsTrialTimer = null;
    // Окно могли подтвердить или выключить гейт вручную — тогда откатывать
    // нечего, и лишнее применение конфига только дёрнуло бы Caddy.
    if (!hasPendingMtlsTrial(db)) return;
    setMtlsEnabled(db, false);
    console.warn(
      '[mtls] испытательное включение не подтверждено в отведённое окно — ' +
        'гейт выключен автоматически (F-10).',
    );
    void applyPanelDomain(db).then((r) => {
      if (r.status === 'failed') {
        console.error(`[mtls] авто-откат: конфиг Caddy не применился: ${r.error}`);
      }
    });
  }, delayMs);
  // Таймер не должен держать процесс живым при остановке панели.
  (mtlsTrialTimer as unknown as { unref?: () => void }).unref?.();
}

/**
 * Пришёл ли запрос ЧЕРЕЗ CADDY, а не по SSH-туннелю мимо него.
 *
 * Это ровно то доказательство, которого не хватало `canEnable` (F-10). При
 * включённом гейте Caddy рвёт рукопожатие без валидного клиентского
 * сертификата — значит запрос, дошедший СКВОЗЬ Caddy, физически не мог его не
 * предъявить. Туннель на `127.0.0.1:9000` идёт мимо и не доказывает ничего:
 * подтвердить оттуда — то же самое, что подтвердить не глядя.
 *
 * Признак — тот же, по которому кука получает флаг `Secure`
 * (`shouldUseSecureCookie`): `x-forwarded-proto`, прочитанный ТОЛЬКО от
 * объявленного доверенного прокси (`PANEL_TRUSTED_PROXIES`, инвариант 5).
 * Заголовок от кого попало здесь не читается — иначе доказательство
 * подделывалось бы одной строкой.
 *
 * Чего эта проверка НЕ ловит: того, кто уже сидит на самом хосте и стучится в
 * `:9000` от имени доверенного прокси. Но это владелец с root'ом либо тот,
 * кто и так победил, — а гейт защищает не от них, а от честной ошибки
 * «включил, а сертификат не поставил».
 */
function arrivedThroughProxy(c: Context): boolean {
  return shouldUseSecureCookie(c);
}

/**
 * Toggle the gate.
 *
 * The failure mode this guards against is self-lockout, and it is unusually
 * unforgiving: `require_and_verify` fails the TLS handshake, so a mistake shows
 * up in the browser as a bare connection error with no page to explain it and no
 * way to undo it except SSH. Hence four protections:
 *
 *  1. Refuse to enable while no usable certificate exists (mtls-service blockers).
 *  2. Apply the Caddy config in the same request, and REVERT the stored setting
 *     if that apply fails — otherwise the panel would claim mTLS is on while
 *     Caddy still serves everyone, or (worse) persist a state that takes effect
 *     on the next unrelated config apply, long after the operator stopped
 *     watching.
 *  3. Require the password to turn it OFF, like any other downgrade.
 *  4. Двухфазность (F-10): первое включение — ИСПЫТАТЕЛЬНОЕ, с окном отката;
 *     подтверждает его повторное включение, пришедшее через Caddy, то есть
 *     сквозь сам гейт. Разбор — в `mtls-service.ts`.
 */
app.put(
  '/mtls',
  requirePermission('manage_settings'),
  zValidator('json', mtlsToggleSchema),
  async (c) => {
    const db = c.get('db');
    const { enabled, password } = c.req.valid('json');

    if (!enabled) {
      // Re-auth against the CALLER's own password (task П4), not the panel-wide
      // hash this used to read: with accounts, that hash belongs to the owner,
      // so an admin turning the gate off would have to type someone else's
      // password — and knowing the owner's password is not what proves intent
      // here.
      const me = getUserById(db, requireUser(c).id);
      if (!password || !me || !(await verifyPassword(password, me.passwordHash))) {
        return c.json(
          { success: false, error: { code: 'UNAUTHORIZED', message: 'Неверный пароль' } },
          401,
        );
      }
    } else {
      const status = getMtlsStatus(db);
      if (!status.canEnable) {
        return c.json(
          {
            success: false,
            error: {
              code: 'MTLS_NOT_READY',
              message: status.blockers.join(' '),
            },
          },
          400,
        );
      }

      // ФАЗА 2 — ПОДТВЕРЖДЕНИЕ (F-10). Испытание уже идёт: это повторное
      // «включить». Засчитываем его только если запрос дошёл через Caddy, то
      // есть сквозь сам гейт: подтверждение из SSH-туннеля ничего не
      // доказывает, а стоило бы владельцу доступа.
      if (status.trial && !status.trial.expired) {
        if (!arrivedThroughProxy(c)) {
          return c.json(
            {
              success: false,
              error: {
                code: 'MTLS_CONFIRM_THROUGH_DOMAIN',
                message:
                  'Подтвердить включение можно только из окна браузера, открытого по адресу панели через HTTPS — именно так панель убеждается, что сертификат у вас действительно принимается. Через SSH-туннель запрос идёт мимо Caddy и ничего не доказывает.',
              },
            },
            409,
          );
        }
        clearMtlsTrial(db);
        cancelMtlsTrialTimer();
        console.warn('[mtls] испытательное включение ПОДТВЕРЖДЕНО — гейт постоянный (F-10)');
        return c.json({ success: true, data: getMtlsStatus(db) });
      }
    }

    const previous = getMtlsStatus(db).enabled;
    setMtlsEnabled(db, enabled);
    // ФАЗА 1 — испытание. Окно заводится ДО применения конфига: если apply
    // упадёт, откат ниже снимет и его.
    const trialUntil = enabled ? armMtlsTrial(db) : null;

    const apply = await applyPanelDomain(db);
    if (apply.status === 'failed') {
      setMtlsEnabled(db, previous);
      clearMtlsTrial(db);
      cancelMtlsTrialTimer();
      return c.json(
        {
          success: false,
          error: {
            code: 'CADDY_APPLY_FAILED',
            message: `Настройка не применена и откачена: ${apply.error}`,
          },
        },
        500,
      );
    }

    if (enabled && trialUntil !== null) {
      armMtlsTrialTimer(db, Math.max(0, trialUntil - Date.now()));
      console.warn(
        `[mtls] испытательное включение до ${new Date(trialUntil).toISOString()} — ` +
          'без подтверждения гейт выключится сам (F-10)',
      );
    } else {
      cancelMtlsTrialTimer();
      console.warn('[mtls] panel client-certificate gate DISABLED');
    }
    return c.json({ success: true, data: getMtlsStatus(db) });
  },
);

/**
 * Re-apply the current config, forcing Caddy to re-read the trust bundle.
 *
 * This is the "Применить сейчас" button, and it is not cosmetic: issuing or
 * revoking a device changes the bundle file while the rendered Caddy JSON stays
 * byte-identical, and Caddy skips reloads it considers unchanged. Without this
 * step a revoked laptop keeps working. applyCaddyConfig sends
 * `Cache-Control: must-revalidate` whenever client certs are configured.
 */
app.post('/mtls/apply', requirePermission('manage_settings'), async (c) => {
  const db = c.get('db');
  const apply = await applyPanelDomain(db);
  if (apply.status === 'failed') {
    return c.json(
      { success: false, error: { code: 'CADDY_APPLY_FAILED', message: apply.error } },
      500,
    );
  }
  return c.json({ success: true, data: getMtlsStatus(db) });
});

/**
 * GET /login-attempts — the audit trail the panel had no way to show.
 * Lets an administrator distinguish a distributed guessing campaign from
 * ordinary traffic. Counts and lock status concern the signed-in account;
 * the attempts list still covers the whole panel.
 */
app.get('/login-attempts', requirePermission('manage_settings'), (c) => {
  const db = c.get('db');
  const account = requireUser(c).username;
  const limit = Number(c.req.query('limit') ?? 50);
  return c.json({
    success: true,
    data: {
      attempts: listRecentAttempts(db, Number.isFinite(limit) ? limit : 50),
      failuresSinceLastSuccess: failuresSinceLastSuccess(db, account),
      lock: getLockStatus(db, account),
    },
  });
});

export default app;
