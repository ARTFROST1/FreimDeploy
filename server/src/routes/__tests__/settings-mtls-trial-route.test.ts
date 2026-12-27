/**
 * F-10: двухфазное включение mTLS на уровне маршрута.
 *
 * Разбор находки — в `server/src/services/mtls-service.ts`, секция «Двухфазное
 * включение». Коротко: `canEnable` смотрел только на файлы (CA, бандл,
 * неистёкший сертификат) и отвечал на вопрос «выписан ли сертификат НА
 * СЕРВЕРЕ». Включение задаёт другой — «сможет ли владелец его ПРЕДЪЯВИТЬ», а на
 * него сервер ответить не может: установлен ли `.p12` в связке ключей ноутбука,
 * выберет ли его браузер, не отозван ли. Ровно так доступ был потерян 30 июля.
 *
 * Здесь проверяется механика: первое включение — испытательное, подтверждение
 * засчитывается только пришедшее ЧЕРЕЗ CADDY, окно снимается на выключении, а
 * неподтверждённое окно гасит гейт само.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import * as schema from '@fd/db';
import { users } from '@fd/db';
import type { DbClient } from '@fd/db';
import { withUser } from '../../__tests__/helpers/auth-context.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

/**
 * Применение конфига Caddy подменяется: реальный путь ходит по SSH. Считаем
 * ВЫЗОВЫ — авто-откат обязан не только записать настройку, но и донести её до
 * работающего Caddy, иначе гейт остаётся требовать сертификат.
 */
const applyCalls = vi.fn();
vi.mock('../../services/caddy-service.js', async () => {
  const actual = await vi.importActual<typeof import('../../services/caddy-service.js')>(
    '../../services/caddy-service.js',
  );
  return {
    ...actual,
    applyServerCaddyConfig: async (...args: unknown[]) => {
      applyCalls(...args);
    },
  };
});

let dir: string;

/** Материал сертификатов на диске — то, на что смотрел прежний `canEnable`. */
function writeMaterial(): void {
  const ca = join(dir, 'ca.crt');
  const bundle = join(dir, 'trusted-clients.pem');
  const manifest = join(dir, 'clients.json');
  writeFileSync(ca, 'ca');
  writeFileSync(bundle, 'leaf');
  writeFileSync(
    manifest,
    JSON.stringify({ clients: [{ name: 'macbook', notAfter: 'Nov  1 10:51:47 2099 GMT' }] }),
  );
  process.env.FD_MTLS_CA_FILE = ca;
  process.env.FD_MTLS_TRUST_BUNDLE = bundle;
  process.env.FD_MTLS_MANIFEST = manifest;
}

async function loadRouter() {
  vi.resetModules();
  return import('../settings.js');
}

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  db.insert(users)
    .values({ id: 'test-user-id', username: 'owner', passwordHash: 'x', role: 'owner' })
    .run();
  // Локальный сервер нужен, иначе applyPanelDomain отвечает `skipped` и путь
  // применения конфига вообще не исполняется. Миграции его уже заводят —
  // добавляем свой только если его почему-то нет.
  const hasLocal = db.select().from(schema.servers).all().length > 0;
  if (!hasLocal) {
    db.insert(schema.servers)
      .values({
        id: 'local',
        name: 'local-test',
        host: '127.0.0.1',
        isLocal: true,
        profile: 'owner',
        status: 'online',
        sshKeyId: null,
      })
      .run();
  }
  return db;
}

function makeApp(db: DbClient, router: Hono<never>) {
  const app = new Hono<{ Variables: { db: DbClient } }>();
  app.use('*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  app.use('*', withUser({ role: 'owner' }));
  app.route('/api/settings', router as never);
  return app;
}

/**
 * TCP-пир запроса. Один и тот же в обоих случаях — и через Caddy, и через
 * SSH-туннель панель видит `127.0.0.1`, потому что оба соединения приходят с
 * этой же машины. Именно поэтому различает их не адрес, а заголовок
 * `x-forwarded-proto`, прочитанный ТОЛЬКО от объявленного доверенного прокси.
 */
const PEER = { incoming: { socket: { remoteAddress: '127.0.0.1' } } };

/**
 * `through: true` — запрос «через Caddy»: доверенный прокси плюс
 * `x-forwarded-proto: https`, то самое, что читает `shouldUseSecureCookie`.
 * `through: false` — SSH-туннель: того же заголовка нет.
 */
async function toggle(
  app: ReturnType<typeof makeApp>,
  body: Record<string, unknown>,
  through: boolean,
): Promise<Response> {
  return app.request(
    '/api/settings/mtls',
    {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        ...(through ? { 'x-forwarded-proto': 'https' } : {}),
      },
      body: JSON.stringify(body),
    },
    PEER,
  );
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fd-mtls-route-'));
  applyCalls.mockClear();
  // Доверенный прокси — то, без чего `x-forwarded-proto` не читается вовсе
  // (инвариант 5): доказательство не должно подделываться заголовком от кого
  // попало.
  process.env.PANEL_TRUSTED_PROXIES = '127.0.0.1';
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  delete process.env.FD_MTLS_CA_FILE;
  delete process.env.FD_MTLS_TRUST_BUNDLE;
  delete process.env.FD_MTLS_MANIFEST;
  delete process.env.PANEL_TRUSTED_PROXIES;
  vi.useRealTimers();
  vi.resetModules();
});

describe('PUT /api/settings/mtls — первая фаза', () => {
  it('включение заводит окно отката, а не включает насовсем', async () => {
    writeMaterial();
    const { default: router, __resetMtlsTrialTimer } = await loadRouter();
    __resetMtlsTrialTimer();
    const db = makeDb();
    const app = makeApp(db, router as never);

    const res = await toggle(app, { enabled: true }, true);
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      data: { enabled: boolean; active: boolean; trial: { expired: boolean } | null };
    };

    expect(json.data.enabled).toBe(true);
    // Гейт УЖЕ требует сертификат: иначе доказывать было бы нечего.
    expect(json.data.active).toBe(true);
    expect(json.data.trial).not.toBeNull();
    expect(json.data.trial?.expired).toBe(false);
    expect(applyCalls).toHaveBeenCalledTimes(1);
    __resetMtlsTrialTimer();
  });

  it('провал применения конфига откатывает и настройку, и окно', async () => {
    writeMaterial();
    applyCalls.mockImplementationOnce(() => {
      throw new Error('caddy недоступен');
    });
    const { default: router, __resetMtlsTrialTimer } = await loadRouter();
    __resetMtlsTrialTimer();
    const db = makeDb();
    const app = makeApp(db, router as never);

    const res = await toggle(app, { enabled: true }, true);
    expect(res.status).toBe(500);

    // Оставленное окно означало бы вооружённый таймер на выключенном гейте.
    const status = await (await app.request('/api/settings/mtls')).json();
    expect((status as { data: { enabled: boolean; trial: unknown } }).data.enabled).toBe(false);
    expect((status as { data: { trial: unknown } }).data.trial).toBeNull();
    __resetMtlsTrialTimer();
  });
});

describe('PUT /api/settings/mtls — вторая фаза, подтверждение', () => {
  it('подтверждение ЧЕРЕЗ CADDY снимает окно и делает гейт постоянным', async () => {
    writeMaterial();
    const { default: router, __resetMtlsTrialTimer } = await loadRouter();
    __resetMtlsTrialTimer();
    const db = makeDb();
    const app = makeApp(db, router as never);

    await toggle(app, { enabled: true }, true);
    const res = await toggle(app, { enabled: true }, true);
    expect(res.status).toBe(200);

    const json = (await res.json()) as { data: { active: boolean; trial: unknown } };
    expect(json.data.trial).toBeNull();
    expect(json.data.active).toBe(true);
    // Подтверждение конфиг не переприменяет: он уже применён первой фазой.
    expect(applyCalls).toHaveBeenCalledTimes(1);
    __resetMtlsTrialTimer();
  });

  it('подтверждение из SSH-туннеля отвергается — оно ничего не доказывает', async () => {
    writeMaterial();
    const { default: router, __resetMtlsTrialTimer } = await loadRouter();
    __resetMtlsTrialTimer();
    const db = makeDb();
    const app = makeApp(db, router as never);

    await toggle(app, { enabled: true }, true);
    const res = await toggle(app, { enabled: true }, false);

    expect(res.status).toBe(409);
    const json = (await res.json()) as { error: { code: string; message: string } };
    expect(json.error.code).toBe('MTLS_CONFIRM_THROUGH_DOMAIN');
    expect(json.error.message).toMatch(/туннель/i);

    // И окно осталось вооружённым: отказ не должен ни подтверждать, ни
    // отменять — он говорит «сделай из другого места».
    const status = (await (await app.request('/api/settings/mtls')).json()) as {
      data: { trial: unknown };
    };
    expect(status.data.trial).not.toBeNull();
    __resetMtlsTrialTimer();
  });

  it('окно, истёкшее без подтверждения, гасит гейт даже без таймера', async () => {
    // Откат — свойство ДАННЫХ, а не удачи процесса: панель могли перезапустить.
    writeMaterial();
    const { default: router, __resetMtlsTrialTimer } = await loadRouter();
    const { MTLS_TRIAL_WINDOW_MS } = await import('../../services/mtls-service.js');
    __resetMtlsTrialTimer();
    const db = makeDb();
    const app = makeApp(db, router as never);

    vi.useFakeTimers();
    await toggle(app, { enabled: true }, true);
    vi.setSystemTime(Date.now() + MTLS_TRIAL_WINDOW_MS + 1000);

    const status = (await (await app.request('/api/settings/mtls')).json()) as {
      data: { enabled: boolean; active: boolean; trial: { expired: boolean } };
    };
    expect(status.data.enabled).toBe(true);
    expect(status.data.trial.expired).toBe(true);
    expect(status.data.active).toBe(false);
    __resetMtlsTrialTimer();
  });

  it('таймер доводит откат до работающего Caddy, а не только до базы', async () => {
    // Запись в базу без применения конфига оставила бы Caddy требовать
    // сертификат — то есть владельца запертым при «выключенном» гейте.
    writeMaterial();
    vi.useFakeTimers();
    const { default: router, __resetMtlsTrialTimer } = await loadRouter();
    const { MTLS_TRIAL_WINDOW_MS } = await import('../../services/mtls-service.js');
    __resetMtlsTrialTimer();
    const db = makeDb();
    const app = makeApp(db, router as never);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await toggle(app, { enabled: true }, true);
    expect(applyCalls).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(MTLS_TRIAL_WINDOW_MS + 1000);

    expect(applyCalls).toHaveBeenCalledTimes(2);
    const status = (await (await app.request('/api/settings/mtls')).json()) as {
      data: { enabled: boolean; trial: unknown };
    };
    expect(status.data.enabled).toBe(false);
    expect(status.data.trial).toBeNull();
    warn.mockRestore();
    __resetMtlsTrialTimer();
  });
});
