import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import type { DbClient } from '@fd/db';
import settingsRouter from '../settings.js';
import { withUser } from '../../__tests__/helpers/auth-context.js';
import { getSetting, getGithubOnboarding, getGithubPat } from '../../services/settings-service.js';
import * as gitService from '../../services/git-service.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

const SETUP_TOKEN = 'setup-token-for-tests';
// ADMIN_PASSWORD_MIN = 14: пароль охраняет root на всех управляемых серверах.
const PASSWORD = 'test-password-1234567';

function makeApp(db: DbClient) {
  const app = new Hono<{ Variables: { db: DbClient } }>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  // /setup itself is unauthenticated (it is the ONE such privileged endpoint),
  // but this app also calls /github-status, which sits behind
  // `requirePermission('view')` since task П4 — hence an explicit caller.
  app.use('*', withUser({ role: 'owner' }));
  app.route('/api/settings', settingsRouter);
  return app;
}

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

function runSetup(app: Hono<{ Variables: { db: DbClient } }>, platformDomain: string) {
  return app.request('/api/settings/setup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      password: PASSWORD,
      githubPat: 'ghp_livetoken1234567890',
      platformDomain,
      setupToken: SETUP_TOKEN,
    }),
  });
}

/** GitHub отвечает «токен живой» — иначе тесты ходили бы в сеть. */
function stubGithubOk() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('{}', { status: 200 })),
  );
}

beforeEach(() => {
  // Без SETUP_TOKEN маршрут требует loopback-пира, а у app.request() сокета нет.
  process.env.SETUP_TOKEN = SETUP_TOKEN;
});

afterEach(() => {
  delete process.env.SETUP_TOKEN;
  vi.unstubAllGlobals();
});

describe('POST /api/settings/setup — bootstrap credential', () => {
  it('fails closed when SETUP_TOKEN is absent, even for an in-process/loopback request', async () => {
    delete process.env.SETUP_TOKEN;
    const db = makeDb();
    const res = await makeApp(db).request('/api/settings/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        password: PASSWORD,
        platformDomain: 'example.com',
        setupToken: SETUP_TOKEN,
      }),
    });

    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe('SETUP_TOKEN_INVALID');
    expect(getSetting(db, 'setup_completed')).toBeNull();
    expect(getSetting(db, 'admin_password_hash')).toBeNull();
  });

  it('atomically lets only one concurrent valid request claim setup', async () => {
    const db = makeDb();
    const app = makeApp(db);
    const request = () =>
      app.request('/api/settings/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          password: PASSWORD,
          platformDomain: '203.0.113.10',
          setupToken: SETUP_TOKEN,
        }),
      });

    const responses = await Promise.all([request(), request()]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    expect(getSetting(db, 'setup_completed')).toBe('true');
  });
});

/**
 * Regression QA F-17: мастер записывал ТОЛЬКО platform_domain, а выбор адреса
 * панели (caddy-service.panelDomainSite) при пустом admin_domain брал его как
 * есть — то есть апекс. Доказано на живом сервере журналом Caddy: сразу после
 * мастера выпущены сертификаты для `obrazz-ai.ru` и `www.obrazz-ai.ru` (www
 * добавляет канонический редирект renderCaddyConfig для апексов), и только
 * после ручного пересохранения в настройках — для `frostdeploy.obrazz-ai.ru`.
 *
 * Панель занимала апекс и www, задуманные под лендинг владельца, и жгла выпуски
 * Let's Encrypt (5 повторов одного набора имён в неделю).
 */
describe('POST /api/settings/setup — адрес панели (F-17)', () => {
  it('для апексного домена записывает admin_domain = frostdeploy.<апекс>', async () => {
    stubGithubOk();
    const db = makeDb();
    const res = await runSetup(makeApp(db), 'obrazz-ai.ru');

    expect(res.status).toBe(200);
    const body = await res.json();

    expect(getSetting(db, 'platform_domain')).toBe('obrazz-ai.ru');
    expect(getSetting(db, 'admin_domain')).toBe('frostdeploy.obrazz-ai.ru');
    // Апекс остаётся свободным — именно это и было сломано.
    expect(getSetting(db, 'admin_domain')).not.toBe('obrazz-ai.ru');

    // Финальному экрану (F-18) нужно знать, куда переезжать.
    expect(body.data.panelDomain).toBe('frostdeploy.obrazz-ai.ru');
    expect(body.data.panelUrl).toBe('https://frostdeploy.obrazz-ai.ru');
    expect(body.data.portalDomain).toBe('cms.obrazz-ai.ru');
  });

  it('учитывает многосоставные TLD: example.co.uk — тоже апекс', async () => {
    stubGithubOk();
    const db = makeDb();
    await runSetup(makeApp(db), 'example.co.uk');

    expect(getSetting(db, 'admin_domain')).toBe('frostdeploy.example.co.uk');
  });

  it('домен, уже являющийся поддоменом, оставляет как есть — без frostdeploy.deploy.example.com', async () => {
    stubGithubOk();
    const db = makeDb();
    await runSetup(makeApp(db), 'deploy.example.com');

    expect(getSetting(db, 'admin_domain')).toBe('deploy.example.com');
  });

  it('для голого IP не пишет admin_domain — маршрутизировать нечего', async () => {
    stubGithubOk();
    const db = makeDb();
    const res = await runSetup(makeApp(db), '203.0.113.10');

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(getSetting(db, 'platform_domain')).toBe('203.0.113.10');
    expect(getSetting(db, 'admin_domain')).toBeNull();
    expect(body.data.panelUrl).toBeNull();
  });
});

/**
 * Regression QA F-18: applyPanelDomain возвращал null и когда конфиг применён,
 * и когда локального сервера нет — «ничего не сделал» было неотличимо от
 * «успех», и мастер молчал в обоих случаях.
 */
describe('POST /api/settings/setup — отчёт о применении конфига Caddy (F-18)', () => {
  it('честно сообщает, что применять было нечего, вместо мнимого успеха', async () => {
    stubGithubOk();
    const db = makeDb();
    // Без локального сервера применять конфиг не к чему — раньше этот случай
    // возвращал ровно тот же null, что и полный успех.
    db.delete(schema.servers).run();

    const res = await runSetup(makeApp(db), 'obrazz-ai.ru');

    const body = await res.json();
    expect(body.data.caddyApplied).toBe(false);
    expect(body.data.caddyError).toBeNull();
    expect(typeof body.data.caddySkipped).toBe('string');
    expect(body.data.caddySkipped).toContain('локального сервера');
  });

  it('провал применения конфига отличим от «делать было нечего»', async () => {
    stubGithubOk();
    const db = makeDb(); // локальный сервер есть, но Caddy на нём не поднят
    const res = await runSetup(makeApp(db), 'obrazz-ai.ru');

    const body = await res.json();
    expect(body.data.caddyApplied).toBe(false);
    expect(body.data.caddySkipped).toBeNull();
    expect(typeof body.data.caddyError).toBe('string');
    // Настройка при этом всё равно завершена: домен сохранён и применится на
    // следующем сохранении — блокировать первый запуск из-за Caddy нельзя.
    expect(getSetting(db, 'setup_completed')).toBe('true');
    expect(getSetting(db, 'admin_domain')).toBe('frostdeploy.obrazz-ai.ru');
  });
});

/**
 * Regression QA F-07: проверялся только префикс токена, поэтому выдуманный
 * `ghp_0000…` проходил настройку целиком, а отказ вылезал позже — при первом
 * обращении к репозиторию — и выглядел не связанным с настройкой.
 */
describe('POST /api/settings/setup — проверка токена GitHub (F-07)', () => {
  it('отвергает токен, который GitHub не принял, и ничего не сохраняет', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('bad credentials', { status: 401 })),
    );
    const db = makeDb();
    const res = await runSetup(makeApp(db), 'obrazz-ai.ru');

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.code).toBe('GITHUB_TOKEN_INVALID');
    expect(body.error.message).toContain('токен');

    // Настройка не должна считаться завершённой наполовину.
    expect(getSetting(db, 'setup_completed')).toBeNull();
    expect(getSetting(db, 'platform_domain')).toBeNull();
    expect(getSetting(db, 'admin_password_hash')).toBeNull();
  });

  it('запоминает срок жизни принятого токена, как это делает страница настроек', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('{}', {
            status: 200,
            headers: { 'github-authentication-token-expiration': '2026-10-27 12:00:00 UTC' },
          }),
      ),
    );
    const db = makeDb();
    await runSetup(makeApp(db), 'obrazz-ai.ru');

    const status = await makeApp(db).request('/api/settings/github-status');
    expect((await status.json()).data).toEqual({
      configured: true,
      valid: true,
      expiresAt: '2026-10-27 12:00:00 UTC',
      // QA F-7: the status is the COMBINED GitHub access state now — which
      // credential (App / PAT) is present, not just "is there a PAT".
      pat: { configured: true },
      app: { configured: false, installed: false },
    });
  });
});

describe('POST /api/settings/setup — GitHub стал необязательным (спека 2026-09-06)', () => {
  // Минор ревью task-6: оба теста ниже ставят `vi.spyOn(gitService,
  // 'validateGithubToken')`, а верхний afterEach файла зовёт только
  // `vi.unstubAllGlobals()` — спаи модуля им не убираются и текут в
  // следующий describe/файл в том же воркере vitest.
  afterEach(() => vi.restoreAllMocks());

  function runSetup(
    db: DbClient,
    body: { password: string; platformDomain: string; githubPat?: string },
  ) {
    return makeApp(db).request('/api/settings/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, setupToken: SETUP_TOKEN }),
    });
  }

  it('без githubPat установка проходит и оставляет онбординг pending', async () => {
    const validateSpy = vi.spyOn(gitService, 'validateGithubToken');
    const db = makeDb();
    const res = await runSetup(db, { password: PASSWORD, platformDomain: 'example.com' });

    expect(res.status).toBe(200);
    expect(getGithubOnboarding(db)).toBe('pending');
    expect(getGithubPat(db)).toBeUndefined();
    // к GitHub не ходили вовсе
    expect(validateSpy).not.toHaveBeenCalled();
  });

  it('с валидным githubPat — как прежде: проверен, сохранён, онбординг done', async () => {
    vi.spyOn(gitService, 'validateGithubToken').mockResolvedValue({
      valid: true,
      expiresAt: null,
      status: 200,
    });
    const db = makeDb();
    const res = await runSetup(db, {
      password: PASSWORD,
      platformDomain: 'example.com',
      githubPat: 'ghp_ok1234567890',
    });

    expect(res.status).toBe(200);
    expect(getGithubOnboarding(db)).toBe('done');
  });
});

/**
 * Regression QA F-04 на реальном маршруте: короткий пароль обязан вернуться
 * текстом, который можно показать человеку, а не списком issues.
 */
describe('POST /api/settings/setup — ошибка валидации читаема (F-04, F-05)', () => {
  it('называет поле и правило про 14 символов', async () => {
    stubGithubOk();
    const db = makeDb();
    const res = await makeApp(db).request('/api/settings/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        password: 'korotkiy',
        githubPat: 'ghp_livetoken1234567890',
        platformDomain: 'obrazz-ai.ru',
        setupToken: SETUP_TOKEN,
      }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.code).toBe('VALIDATION_ERROR');
    expect(body.error.message).toContain('password');
    expect(body.error.message).toContain('14');
  });

  it('отвергает мусор в поле домена, а не уносит его в конфиг Caddy (F-08)', async () => {
    stubGithubOk();
    const db = makeDb();
    const res = await makeApp(db).request('/api/settings/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        password: PASSWORD,
        githubPat: 'ghp_livetoken1234567890',
        platformDomain: 'https://obrazz-ai.ru/panel',
        setupToken: SETUP_TOKEN,
      }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.message).toContain('platformDomain');
  });
});
