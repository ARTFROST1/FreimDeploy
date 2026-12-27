import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * The invariant under test is "never render a config that locks the operator out".
 *
 * Enabling client-certificate checking without usable certificate material makes
 * Caddy reject every handshake on the panel's domain. A TLS-layer refusal cannot
 * render an explanation, so the browser shows a bare connection error and the only
 * way back is SSH. Every case below is a way that state could be reached.
 */

let dir: string;
let caFile: string;
let bundleFile: string;
let manifestFile: string;

/** Paths are read at import time, so the module must be re-imported per case. */
async function loadService() {
  process.env.FD_MTLS_CA_FILE = caFile;
  process.env.FD_MTLS_TRUST_BUNDLE = bundleFile;
  process.env.FD_MTLS_MANIFEST = manifestFile;
  vi.resetModules();
  return import('../mtls-service.js');
}

/** Minimal stand-in for the settings table. */
function fakeDb(settings: Record<string, string>) {
  return { __settings: settings } as never;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fd-mtls-test-'));
  caFile = join(dir, 'ca.crt');
  bundleFile = join(dir, 'trusted-clients.pem');
  manifestFile = join(dir, 'clients.json');

  vi.doMock('../settings-service.js', () => ({
    getSetting: (db: { __settings: Record<string, string> }, key: string) =>
      db.__settings[key] ?? null,
    setSetting: (db: { __settings: Record<string, string> }, key: string, value: string) => {
      db.__settings[key] = value;
    },
    deleteSetting: (db: { __settings: Record<string, string> }, key: string) => {
      delete db.__settings[key];
    },
  }));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  delete process.env.FD_MTLS_CA_FILE;
  delete process.env.FD_MTLS_TRUST_BUNDLE;
  delete process.env.FD_MTLS_MANIFEST;
  vi.doUnmock('../settings-service.js');
  vi.resetModules();
});

const FUTURE = 'Nov  1 10:51:47 2099 GMT';
const PAST = 'Nov  1 10:51:47 2001 GMT';

function writeMaterial(clients: Array<{ name: string; notAfter: string }>, revoked: string[] = []) {
  writeFileSync(caFile, '-----BEGIN CERTIFICATE-----\nca\n-----END CERTIFICATE-----\n');
  writeFileSync(bundleFile, clients.map((c) => `leaf-${c.name}\n`).join(''));
  writeFileSync(manifestFile, JSON.stringify({ clients, revoked }));
}

describe('getMtlsStatus — readiness', () => {
  it('blocks enabling when the CA was never initialised', async () => {
    const { getMtlsStatus } = await loadService();
    const status = getMtlsStatus(fakeDb({}));

    expect(status.caInitialised).toBe(false);
    expect(status.canEnable).toBe(false);
    expect(status.blockers.join(' ')).toContain('fd-mtls init');
  });

  it('blocks enabling when the CA exists but no certificate was issued', async () => {
    writeFileSync(caFile, 'ca');
    const { getMtlsStatus } = await loadService();
    const status = getMtlsStatus(fakeDb({}));

    expect(status.caInitialised).toBe(true);
    expect(status.hasClients).toBe(false);
    expect(status.canEnable).toBe(false);
    expect(status.blockers.join(' ')).toContain('fd-mtls issue');
  });

  it('allows enabling once a usable certificate exists', async () => {
    writeMaterial([{ name: 'macbook', notAfter: FUTURE }]);
    const { getMtlsStatus } = await loadService();
    const status = getMtlsStatus(fakeDb({}));

    expect(status.canEnable).toBe(true);
    expect(status.blockers).toEqual([]);
    expect(status.clients).toHaveLength(1);
  });

  it('does NOT count an expired certificate as usable', async () => {
    // The dangerous case: material is on disk, so a naive existence check says
    // "ready", but no device can actually complete a handshake.
    writeMaterial([{ name: 'old-laptop', notAfter: PAST }]);
    const { getMtlsStatus } = await loadService();
    const status = getMtlsStatus(fakeDb({}));

    expect(status.clients[0]!.expired).toBe(true);
    expect(status.hasClients).toBe(false);
    expect(status.canEnable).toBe(false);
  });

  it('flags a certificate expiring within 30 days without calling it unusable', async () => {
    const soon = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toUTCString();
    writeMaterial([{ name: 'macbook', notAfter: soon }]);
    const { getMtlsStatus } = await loadService();
    const status = getMtlsStatus(fakeDb({}));

    expect(status.clients[0]!.expiringSoon).toBe(true);
    expect(status.clients[0]!.expired).toBe(false);
    expect(status.canEnable).toBe(true);
  });

  it('treats an unparseable expiry as present rather than expired', async () => {
    // Guards against a date-format change silently reporting "you have no
    // working certificate" while the device in fact still works.
    writeMaterial([{ name: 'macbook', notAfter: 'not a date' }]);
    const { getMtlsStatus } = await loadService();
    const status = getMtlsStatus(fakeDb({}));

    expect(status.clients[0]!.expiresInDays).toBeNull();
    expect(status.clients[0]!.expired).toBe(false);
    expect(status.canEnable).toBe(true);
  });

  it('survives a corrupt manifest instead of failing the security page', async () => {
    writeFileSync(caFile, 'ca');
    writeFileSync(bundleFile, 'leaf');
    writeFileSync(manifestFile, '{ this is not json');
    const { getMtlsStatus } = await loadService();

    const status = getMtlsStatus(fakeDb({}));
    expect(status.clients).toEqual([]);
    expect(status.canEnable).toBe(false);
  });

  it('reports revoked device names from the manifest', async () => {
    writeMaterial([{ name: 'macbook', notAfter: FUTURE }], ['stolen-phone']);
    const { getMtlsStatus } = await loadService();

    expect(getMtlsStatus(fakeDb({})).revoked).toEqual(['stolen-phone']);
  });
});

describe('isPanelMtlsActive — intent vs reality', () => {
  it('is false when the setting is off, even with certificates present', async () => {
    writeMaterial([{ name: 'macbook', notAfter: FUTURE }]);
    const { isPanelMtlsActive } = await loadService();

    expect(isPanelMtlsActive(fakeDb({}))).toBe(false);
  });

  it('is true when the setting is on and material is usable', async () => {
    writeMaterial([{ name: 'macbook', notAfter: FUTURE }]);
    const { isPanelMtlsActive } = await loadService();

    expect(isPanelMtlsActive(fakeDb({ panel_mtls_enabled: 'true' }))).toBe(true);
  });

  it('refuses — loudly — when the setting is on but the material vanished', async () => {
    // The lockout scenario: /etc/frostdeploy/mtls restored from a backup that
    // predates the CA, or the disk replaced. Rendering require_and_verify here
    // would take the panel off the network with no way back except SSH.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { isPanelMtlsActive } = await loadService();

    expect(isPanelMtlsActive(fakeDb({ panel_mtls_enabled: 'true' }))).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('mTLS НЕ включён'));
    warn.mockRestore();
  });

  it('refuses when every issued certificate has expired', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    writeMaterial([{ name: 'old', notAfter: PAST }]);
    const { isPanelMtlsActive } = await loadService();

    expect(isPanelMtlsActive(fakeDb({ panel_mtls_enabled: 'true' }))).toBe(false);
    warn.mockRestore();
  });
});

describe('setMtlsEnabled', () => {
  it('stores intent only, leaving the apply to the caller', async () => {
    const { setMtlsEnabled, MTLS_ENABLED_KEY } = await loadService();
    const settings: Record<string, string> = {};
    const db = fakeDb(settings);

    setMtlsEnabled(db, true);
    expect(settings[MTLS_ENABLED_KEY]).toBe('true');
    setMtlsEnabled(db, false);
    expect(settings[MTLS_ENABLED_KEY]).toBe('false');
  });
});

/**
 * F-10: двухфазное включение.
 *
 * `canEnable` отвечает на вопрос «выписан ли сертификат НА СЕРВЕРЕ», а
 * включение задаёт другой — «сможет ли владелец его ПРЕДЪЯВИТЬ». Установлен
 * ли `.p12` в связке ключей ноутбука, выберет ли его браузер, не отозван ли —
 * сервер не знает ничего из этого. Именно так доступ был потерян 30 июля:
 * файлы на месте, устройство — нет. И цена ошибки здесь необычна:
 * `require_and_verify` рвёт TLS-рукопожатие, странице не на чем отрисоваться,
 * кнопке «отменить» негде появиться.
 */
describe('испытательное включение mTLS (F-10)', () => {
  it('вооружённое окно НЕ гасит гейт — иначе доказывать было бы нечего', async () => {
    writeMaterial([{ name: 'macbook', notAfter: FUTURE }]);
    const { getMtlsStatus, armMtlsTrial, MTLS_ENABLED_KEY } = await loadService();
    const db = fakeDb({ [MTLS_ENABLED_KEY]: 'true' });

    const now = Date.now();
    const until = armMtlsTrial(db, now);

    const status = getMtlsStatus(db, now + 1000);
    expect(status.active).toBe(true);
    expect(status.trial).toEqual({ until, remainingMs: until - (now + 1000), expired: false });
  });

  it('истёкшее окно гасит гейт САМО, до всякого таймера', async () => {
    // Ключевое свойство: откат — это факт про ДАННЫЕ, а не про то, пережил ли
    // процесс панели свои десять минут. Следующий рендер конфига Caddy —
    // хоть от постороннего деплоя — снимет требование сертификата.
    writeMaterial([{ name: 'macbook', notAfter: FUTURE }]);
    const { getMtlsStatus, armMtlsTrial, MTLS_ENABLED_KEY, MTLS_TRIAL_WINDOW_MS } =
      await loadService();
    const db = fakeDb({ [MTLS_ENABLED_KEY]: 'true' });

    const now = Date.now();
    armMtlsTrial(db, now);

    const status = getMtlsStatus(db, now + MTLS_TRIAL_WINDOW_MS + 1);
    expect(status.trial?.expired).toBe(true);
    expect(status.trial?.remainingMs).toBe(0);
    expect(status.active).toBe(false);
    // Намерение при этом НЕ переписано: владелец действительно просил включить,
    // и статус обязан показывать расхождение, а не прятать его.
    expect(status.enabled).toBe(true);
  });

  it('isPanelMtlsActive не рендерит гейт по неподтверждённому окну и говорит почему', async () => {
    writeMaterial([{ name: 'macbook', notAfter: FUTURE }]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { isPanelMtlsActive, MTLS_ENABLED_KEY, MTLS_TRIAL_KEY } = await loadService();
    const db = fakeDb({ [MTLS_ENABLED_KEY]: 'true', [MTLS_TRIAL_KEY]: String(Date.now() - 1) });

    expect(isPanelMtlsActive(db)).toBe(false);
    // Причина названа своя: «материала нет» чинится выпуском сертификата, а
    // это — повторным включением с подтверждением. Одна строка на две причины
    // отправила бы владельца не туда.
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('не подтверждено'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('mTLS НЕ включён'));
    warn.mockRestore();
  });

  it('подтверждение снимает окно, гейт остаётся включённым', async () => {
    writeMaterial([{ name: 'macbook', notAfter: FUTURE }]);
    const { getMtlsStatus, armMtlsTrial, clearMtlsTrial, hasPendingMtlsTrial, MTLS_ENABLED_KEY } =
      await loadService();
    const db = fakeDb({ [MTLS_ENABLED_KEY]: 'true' });

    armMtlsTrial(db, Date.now());
    expect(hasPendingMtlsTrial(db)).toBe(true);

    clearMtlsTrial(db);
    expect(hasPendingMtlsTrial(db)).toBe(false);

    // И через час после снятия — по-прежнему активен: подтверждённый гейт не
    // должен погаснуть по забытому дедлайну.
    const later = getMtlsStatus(db, Date.now() + 60 * 60 * 1000);
    expect(later.active).toBe(true);
    expect(later.trial).toBeNull();
  });

  it('выключение снимает окно вместе с намерением', async () => {
    writeMaterial([{ name: 'macbook', notAfter: FUTURE }]);
    const { setMtlsEnabled, armMtlsTrial, hasPendingMtlsTrial, MTLS_ENABLED_KEY } =
      await loadService();
    const settings: Record<string, string> = { [MTLS_ENABLED_KEY]: 'true' };
    const db = fakeDb(settings);
    armMtlsTrial(db, Date.now());

    setMtlsEnabled(db, false);

    // Оставленный дедлайн потом уронил бы таймер на уже выключенный гейт и
    // переприменил конфиг без причины.
    expect(hasPendingMtlsTrial(db)).toBe(false);
    expect(settings[MTLS_ENABLED_KEY]).toBe('false');
  });

  it('мусор в ключе окна читается как «окна нет», а не как вечное испытание', async () => {
    // Иначе испорченное значение молча погасило бы работающий гейт.
    writeMaterial([{ name: 'macbook', notAfter: FUTURE }]);
    const { getMtlsStatus, MTLS_ENABLED_KEY, MTLS_TRIAL_KEY } = await loadService();
    const db = fakeDb({ [MTLS_ENABLED_KEY]: 'true', [MTLS_TRIAL_KEY]: 'позавчера' });

    const status = getMtlsStatus(db);
    expect(status.trial).toBeNull();
    expect(status.active).toBe(true);
  });

  it('окно — десять минут: верхняя граница паники, а не «на всякий случай»', async () => {
    const { MTLS_TRIAL_WINDOW_MS } = await loadService();
    expect(MTLS_TRIAL_WINDOW_MS).toBe(10 * 60 * 1000);
  });
});
