import { Hono } from 'hono';
import type { DbClient } from '@fd/db';
import {
  buildAppManifest,
  createManifestState,
  consumeManifestState,
  exchangeManifestCode,
  saveGithubAppFromManifest,
  getGithubAppStatus,
  setInstallationId,
  verifyInstallationBelongsToApp,
  listInstallationRepos,
} from '../services/github-app-service.js';
import { panelDomainSite } from '../services/caddy-service.js';
import { requirePermission, requireUser } from '../middleware/permissions.js';
import { recordAudit, AUDIT_EVENTS } from '../services/audit-service.js';
import { getClientIp } from '../middleware/ip-whitelist.js';
import { getGithubOnboarding, setGithubOnboarding } from '../services/settings-service.js';

type Env = { Variables: { db: DbClient } };

const DIGITS = /^[0-9]+$/;

/**
 * Публичный origin, по которому GitHub достучится до панели
 * (`hook_attributes.url` / `redirect_url` / `setup_url` в манифесте).
 *
 * ИСТОЧНИК ПРАВДЫ — НАСТРОЙКА, А НЕ ЗАГОЛОВОК `Host` (§4.1). Раньше origin
 * собирался из `Host` запроса, то есть из ввода КЛИЕНТА. За доверенным Caddy
 * подделать его нельзя, и эксплуатации на живой инсталляции не было, — но
 * панель слушает и свой порт напрямую, а цена подделки здесь высокая: эти три
 * адреса уезжают В GITHUB и становятся местами, куда GitHub потом шлёт
 * вебхуки и возвращает одноразовый `code` создания App'а вместе с его
 * приватным ключом.
 *
 * У панели есть собственное имя, которое она про себя знает: `admin_domain`,
 * иначе `platform_domain`. `panelDomainSite` — та же функция, по которой
 * панель настраивает себе маршрут в Caddy, поэтому манифест и реальный
 * маршрут не могут разойтись: одно вычисление, один ответ.
 *
 * Схема всегда `https`. Домен панели обслуживается Caddy, который сам берёт
 * сертификат; `http` тут означал бы адрес, по которому панель не отвечает.
 *
 * `null` — домена нет (или в настройке голый IP: `isRoutableDomain` его
 * отвергает). Возврат к `Host` в этом случае был бы худшим из вариантов —
 * см. отказ в самом роуте.
 */
function panelOrigin(db: DbClient): string | null {
  const site = panelDomainSite(db);
  return site ? `https://${site.domain}` : null;
}

/** Куда возвращать браузер после GitHub: пока первый запуск не завершён —
 *  на экран онбординга, иначе в настройки. Вычислять ДО перевода в `done`. */
function postGithubRedirectBase(db: DbClient): '/welcome/github' | '/settings/github' {
  return getGithubOnboarding(db) === 'pending' ? '/welcome/github' : '/settings/github';
}

export function createGithubAppRouter() {
  const app = new Hono<Env>();

  /**
   * POST /api/github-app/manifest-state — session-gated (default authMiddleware,
   * this path is NOT in PUBLIC_PATHS). Generates the one-time state + the
   * manifest object the UI POSTs, as a plain HTML form, to GitHub's
   * `/settings/apps/new` — that's a browser page, not a JSON API, so this
   * response only hands the UI the ingredients (task П3 requirement 1).
   */
  app.post('/manifest-state', requirePermission('manage_settings'), (c) => {
    const origin = panelOrigin(c.get('db'));
    // ОТКАЗ, а не молчаливый откат на `Host` (§4.1). App, созданный с
    // адресом вида `127.0.0.1:9000`, сломан ПО ПОСТРОЕНИЮ: GitHub физически
    // не может доставить туда вебхук, то есть автодеплой не заработает
    // никогда — а выяснится это недели спустя, вопросом «почему не
    // деплоится». Отказ называет недостающий шаг сразу; `code` создания
    // App'а и его приватный ключ при этом никуда не уезжают.
    if (!origin) {
      return c.json(
        {
          success: false,
          error: {
            code: 'PANEL_DOMAIN_REQUIRED',
            message:
              'Сначала задайте домен панели (Настройки → Домен). GitHub должен уметь достучаться до вебхука, а на loopback или голый IP он его не доставит.',
          },
        },
        400,
      );
    }
    const manifest = buildAppManifest(origin);
    const { state } = createManifestState();
    return c.json({
      success: true,
      data: {
        state,
        manifest,
        createUrl: `https://github.com/settings/apps/new?state=${encodeURIComponent(state)}`,
      },
    });
  });

  /**
   * GET /api/github-app/callback?code=&state= — GitHub redirects the owner's
   * browser here after the manifest form is submitted. Session-gated (this
   * path is NOT in PUBLIC_PATHS) because the browser making this GET is the
   * already-logged-in owner's — SameSite=Lax lets the session cookie survive
   * this cross-site top-level GET navigation (server/src/routes/auth.ts).
   * `state` is consumed exactly once (task П3 requirement 2).
   */
  app.get('/callback', requirePermission('manage_settings'), async (c) => {
    const db = c.get('db');
    const base = postGithubRedirectBase(db);
    const code = c.req.query('code');
    const state = c.req.query('state');

    if (!code || !state || !consumeManifestState(state)) {
      return c.redirect(`${base}?error=state`, 302);
    }

    try {
      const data = await exchangeManifestCode(code);
      saveGithubAppFromManifest(db, data);
      // F3: this is the moment the panel takes custody of an App private key
      // that can sign requests for every repository the App is later installed
      // on. Identifiers only — the three secret columns never go near the
      // journal. Failures are NOT audited: an exchange that did not happen is
      // not an event, and this path is reachable by anyone who can make the
      // owner's browser follow a link.
      const me = requireUser(c);
      recordAudit(db, {
        event: AUDIT_EVENTS.githubAppCreated,
        userId: me.id,
        username: me.username,
        ip: getClientIp(c),
        details: { appId: data.id, slug: data.slug },
      });
      return c.redirect(`https://github.com/apps/${data.slug}/installations/new`, 302);
    } catch (err) {
      console.error(
        `[github-app] manifest exchange failed: ${err instanceof Error ? err.message : 'unknown error'}`,
      );
      return c.redirect(`${base}?error=exchange`, 302);
    }
  });

  /**
   * GET /api/github-app/install-callback?installation_id=&setup_action= —
   * GitHub redirects here once the owner finishes (or cancels) the
   * install-App step. Session-gated for the same reason as `/callback`.
   * `installation_id` is untrusted input on this GET, so it's confirmed
   * against GitHub itself under the App's own JWT before being persisted
   * (anti-confused-deputy — task П3 requirement 3).
   */
  app.get('/install-callback', requirePermission('manage_settings'), async (c) => {
    const db = c.get('db');
    // Вычисляется ДО возможного перевода в `done` ниже — иначе успешная
    // установка из онбординга уедет в настройки, минуя финальный экран.
    const base = postGithubRedirectBase(db);
    const installationId = c.req.query('installation_id');
    const setupAction = c.req.query('setup_action');

    if (setupAction === 'request') {
      // Owner requested installation but an org admin has to approve it —
      // nothing to persist yet.
      return c.redirect(`${base}?installRequested=1`, 302);
    }

    if (!installationId || !DIGITS.test(installationId)) {
      return c.redirect(`${base}?error=install`, 302);
    }

    const belongs = await verifyInstallationBelongsToApp(db, Number(installationId));
    if (!belongs) {
      return c.redirect(`${base}?error=install`, 302);
    }

    setInstallationId(db, Number(installationId));
    setGithubOnboarding(db, 'done');
    // Audited only AFTER `verifyInstallationBelongsToApp` — before that the id
    // is an untrusted query parameter, and journalling it would mean anyone
    // able to steer the owner's browser could write lines into the trail.
    const me = requireUser(c);
    recordAudit(db, {
      event: AUDIT_EVENTS.githubAppInstalled,
      userId: me.id,
      username: me.username,
      ip: getClientIp(c),
      details: { installationId: Number(installationId) },
    });
    return c.redirect(`${base}?installed=1`, 302);
  });

  /**
   * GET /api/github-app/status — non-secret projection of the configured
   * App for the settings page (configured/installed/slug/appId/installationId).
   */
  app.get('/status', requirePermission('view'), (c) => {
    const db = c.get('db');
    return c.json({ success: true, data: getGithubAppStatus(db) });
  });

  /**
   * GET /api/github-app/repos — repository picker + "check access" action
   * (task П3 requirement 4): every repo the installation can see, fully
   * paginated.
   */
  app.get('/repos', requirePermission('view'), async (c) => {
    const db = c.get('db');
    try {
      // force: владелец нажал «Проверить доступ» — он спрашивает СЕЙЧАС.
      // Кэш обслуживает горячий путь кредов, а не эту кнопку.
      const repos = await listInstallationRepos(db, { force: true });
      return c.json({ success: true, data: repos });
    } catch (err) {
      return c.json(
        {
          success: false,
          error: {
            code: 'GITHUB_APP_ERROR',
            message: err instanceof Error ? err.message : 'Не удалось получить список репозиториев',
          },
        },
        502,
      );
    }
  });

  return app;
}
