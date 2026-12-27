import { describe, it, expect, vi, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import type { DbClient } from '@fd/db';
import type { SelfUpdateRun } from '@fd/shared';
import {
  sendDeployNotification,
  sendTelegramMessage,
  sendDeployWebhook,
  sendPanelUpdateNotification,
  buildTelegramText,
  buildPanelUpdateText,
  isNotifyOnSuccessEnabled,
  isNotifyOnFailedEnabled,
  TELEGRAM_TOKEN_SETTING_KEY,
  TELEGRAM_CHAT_ID_SETTING_KEY,
  WEBHOOK_URL_SETTING_KEY,
  NOTIFY_ON_SUCCESS_SETTING_KEY,
  NOTIFY_ON_FAILED_SETTING_KEY,
  type DeployNotifyEvent,
} from '../notify-service.js';
import { setSetting, setEncryptedSetting } from '../settings-service.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

type FetchMock = (url: string | URL, init?: RequestInit) => Promise<Response>;

const SUCCESS_EVENT: DeployNotifyEvent = {
  projectName: 'les-mubles',
  status: 'success',
  durationMs: 12_345,
  commitSha: 'abcdef1234567890',
};

const FAILED_EVENT: DeployNotifyEvent = {
  projectName: 'les-mubles',
  status: 'failed',
  durationMs: 4_200,
  commitSha: 'abcdef1234567890',
  error: 'npm ci failed: exit 1',
};

describe('isNotifyOnSuccessEnabled / isNotifyOnFailedEnabled — defaults', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
  });

  it('success defaults to OFF when never saved', () => {
    expect(isNotifyOnSuccessEnabled(db)).toBe(false);
  });

  it('failed defaults to ON when never saved', () => {
    expect(isNotifyOnFailedEnabled(db)).toBe(true);
  });

  it('both flip when explicitly saved', () => {
    setSetting(db, NOTIFY_ON_SUCCESS_SETTING_KEY, 'true');
    setSetting(db, NOTIFY_ON_FAILED_SETTING_KEY, 'false');
    expect(isNotifyOnSuccessEnabled(db)).toBe(true);
    expect(isNotifyOnFailedEnabled(db)).toBe(false);
  });
});

describe('buildTelegramText', () => {
  it('is plain text with no markdown markers, even from an attacker-influenced error', () => {
    const text = buildTelegramText({
      ...FAILED_EVENT,
      error: '*bold* _italic_ [link](http://evil.example) `code`',
    });
    // The point is not that these characters are stripped (they are not —
    // this is plain text) but that the caller never sets parse_mode, so
    // Telegram never re-interprets them. This test pins the CONTENT so a
    // future change that starts stripping/escaping is visible in the diff.
    expect(text).toContain('*bold* _italic_ [link](http://evil.example) `code`');
  });

  it('truncates a long error to 500 chars', () => {
    const text = buildTelegramText({ ...FAILED_EVENT, error: 'x'.repeat(2000) });
    const errorLine = text.split('\n').pop()!;
    expect(errorLine.length).toBe(500);
  });

  it('redacts secret-shaped tokens in the error before truncating', () => {
    const text = buildTelegramText({
      ...FAILED_EVENT,
      error: `remote: Invalid credentials: ghp_${'a'.repeat(36)}`,
    });
    expect(text).not.toContain('ghp_' + 'a'.repeat(36));
    expect(text).toContain('gh_***');
  });

  it('omits the error section on success', () => {
    const text = buildTelegramText(SUCCESS_EVENT);
    expect(text).not.toContain('undefined');
    expect(text.split('\n')).toHaveLength(3);
  });
});

describe('sendTelegramMessage', () => {
  it('POSTs to the Bot API sendMessage endpoint with plain text, no parse_mode', async () => {
    const fetchImpl = vi.fn<FetchMock>(async () => new Response('{}', { status: 200 }));
    const ok = await sendTelegramMessage('123:ABC', '999', 'hello', { fetchImpl });
    expect(ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe('https://api.telegram.org/bot123:ABC/sendMessage');
    const body = JSON.parse(init!.body as string);
    expect(body).toEqual({ chat_id: '999', text: 'hello' });
    expect(body.parse_mode).toBeUndefined();
  });

  it('returns false (never throws) on a non-2xx response', async () => {
    const fetchImpl = vi.fn<FetchMock>(async () => new Response('nope', { status: 400 }));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const ok = await sendTelegramMessage('123:ABC', '999', 'hi', { fetchImpl });
    expect(ok).toBe(false);
    err.mockRestore();
  });

  it('returns false (never throws) when fetch rejects', async () => {
    const fetchImpl = vi.fn<FetchMock>(async () => {
      throw new Error('ECONNREFUSED');
    });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const ok = await sendTelegramMessage('123:ABC', '999', 'hi', { fetchImpl });
    expect(ok).toBe(false);
    err.mockRestore();
  });

  it('never logs the bot token unmasked, even on failure', async () => {
    const fetchImpl = vi.fn<FetchMock>(async () => {
      throw new Error('boom');
    });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await sendTelegramMessage('super-secret-token', '999', 'hi', { fetchImpl });
    const logged = err.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).not.toContain('super-secret-token');
    err.mockRestore();
  });

  it('passes an abort signal so a hung endpoint cannot block forever', async () => {
    const fetchImpl = vi.fn<FetchMock>(async (_url, init) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return new Response('{}', { status: 200 });
    });
    await sendTelegramMessage('123:ABC', '999', 'hi', { fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('sendDeployWebhook', () => {
  it('POSTs the documented JSON shape', async () => {
    const fetchImpl = vi.fn<FetchMock>(async () => new Response('{}', { status: 200 }));
    const ok = await sendDeployWebhook('https://example.com/hook', FAILED_EVENT, { fetchImpl });
    expect(ok).toBe(true);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe('https://example.com/hook');
    const body = JSON.parse(init!.body as string);
    expect(body).toMatchObject({
      event: 'deploy',
      project: 'les-mubles',
      status: 'failed',
      durationMs: 4_200,
      commitSha: 'abcdef1234567890',
      error: 'npm ci failed: exit 1',
    });
    expect(typeof body.timestamp).toBe('string');
  });

  it('omits `error` on success', async () => {
    const fetchImpl = vi.fn<FetchMock>(async () => new Response('{}', { status: 200 }));
    await sendDeployWebhook('https://example.com/hook', SUCCESS_EVENT, { fetchImpl });
    const [, init] = fetchImpl.mock.calls[0]!;
    const body = JSON.parse(init!.body as string);
    expect(body.error).toBeUndefined();
  });

  it('returns false (never throws) on a non-2xx response or network failure', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failing = vi.fn<FetchMock>(async () => new Response('nope', { status: 500 }));
    expect(
      await sendDeployWebhook('https://example.com/hook', SUCCESS_EVENT, { fetchImpl: failing }),
    ).toBe(false);
    const throwing = vi.fn<FetchMock>(async () => {
      throw new Error('DNS fail');
    });
    expect(
      await sendDeployWebhook('https://example.com/hook', SUCCESS_EVENT, { fetchImpl: throwing }),
    ).toBe(false);
    err.mockRestore();
  });
});

describe('sendDeployNotification', () => {
  let db: DbClient;
  let fetchImpl: ReturnType<typeof vi.fn<FetchMock>>;

  beforeEach(() => {
    db = makeDb();
    fetchImpl = vi.fn<FetchMock>(async () => new Response('{}', { status: 200 }));
  });

  it('never sends for status "cancelled", regardless of flags', async () => {
    setSetting(db, NOTIFY_ON_FAILED_SETTING_KEY, 'true');
    setSetting(db, NOTIFY_ON_SUCCESS_SETTING_KEY, 'true');
    setEncryptedSetting(db, TELEGRAM_TOKEN_SETTING_KEY, '123:ABC');
    setSetting(db, TELEGRAM_CHAT_ID_SETTING_KEY, '999');
    setEncryptedSetting(db, WEBHOOK_URL_SETTING_KEY, 'https://example.com/hook');

    await sendDeployNotification(db, { ...SUCCESS_EVENT, status: 'cancelled' }, { fetchImpl });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('success while notify_on_deploy_success is OFF (the default) does not send', async () => {
    setEncryptedSetting(db, TELEGRAM_TOKEN_SETTING_KEY, '123:ABC');
    setSetting(db, TELEGRAM_CHAT_ID_SETTING_KEY, '999');

    await sendDeployNotification(db, SUCCESS_EVENT, { fetchImpl });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('success sends once the flag is turned ON', async () => {
    setSetting(db, NOTIFY_ON_SUCCESS_SETTING_KEY, 'true');
    setEncryptedSetting(db, TELEGRAM_TOKEN_SETTING_KEY, '123:ABC');
    setSetting(db, TELEGRAM_CHAT_ID_SETTING_KEY, '999');

    await sendDeployNotification(db, SUCCESS_EVENT, { fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('failed sends to BOTH channels by default (failed=ON out of the box)', async () => {
    setEncryptedSetting(db, TELEGRAM_TOKEN_SETTING_KEY, '123:ABC');
    setSetting(db, TELEGRAM_CHAT_ID_SETTING_KEY, '999');
    setEncryptedSetting(db, WEBHOOK_URL_SETTING_KEY, 'https://example.com/hook');

    await sendDeployNotification(db, FAILED_EVENT, { fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const urls = fetchImpl.mock.calls.map((c) => c[0]);
    expect(urls).toContain('https://api.telegram.org/bot123:ABC/sendMessage');
    expect(urls).toContain('https://example.com/hook');
  });

  it('failed does not send when notify_on_deploy_failed is explicitly OFF', async () => {
    setSetting(db, NOTIFY_ON_FAILED_SETTING_KEY, 'false');
    setEncryptedSetting(db, TELEGRAM_TOKEN_SETTING_KEY, '123:ABC');
    setSetting(db, TELEGRAM_CHAT_ID_SETTING_KEY, '999');

    await sendDeployNotification(db, FAILED_EVENT, { fetchImpl });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('skips telegram when only the token OR only the chat id is configured', async () => {
    setEncryptedSetting(db, TELEGRAM_TOKEN_SETTING_KEY, '123:ABC');
    // no chat id saved
    await sendDeployNotification(db, FAILED_EVENT, { fetchImpl });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('an unreachable channel never throws out of sendDeployNotification', async () => {
    setEncryptedSetting(db, TELEGRAM_TOKEN_SETTING_KEY, '123:ABC');
    setSetting(db, TELEGRAM_CHAT_ID_SETTING_KEY, '999');
    setEncryptedSetting(db, WEBHOOK_URL_SETTING_KEY, 'https://example.com/hook');
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const throwing = vi.fn<FetchMock>(async () => {
      throw new Error('network down');
    });

    await expect(
      sendDeployNotification(db, FAILED_EVENT, { fetchImpl: throwing }),
    ).resolves.toBeUndefined();
    err.mockRestore();
  });

  it('does nothing (no channels configured) without throwing', async () => {
    setSetting(db, NOTIFY_ON_SUCCESS_SETTING_KEY, 'true');
    await expect(sendDeployNotification(db, SUCCESS_EVENT, { fetchImpl })).resolves.toBeUndefined();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('sendPanelUpdateNotification', () => {
  const run: SelfUpdateRun = {
    startedAt: '2026-09-07T01:00:00Z',
    fromVersion: '0.19.0',
    toVersion: '0.20.0',
    trigger: 'auto',
    result: 'success',
    finishedAt: '2026-09-07T01:02:00Z',
  };

  it('текст называет обе версии, триггер и исход', () => {
    const text = buildPanelUpdateText(run);
    expect(text).toContain('0.19.0');
    expect(text).toContain('0.20.0');
    expect(text).toMatch(/автомат/i);
    const failed = buildPanelUpdateText({
      ...run,
      result: 'failed',
      trigger: 'manual',
      actor: 'artfrost',
    });
    expect(failed).toMatch(/не удалось/i);
    expect(failed).toContain('artfrost');
    expect(failed, 'провал самого обновления = откат CLI').toMatch(/откат/i);
  });

  it('провал СТАРТА (`error` в записи) называет причину и не обещает отката', () => {
    // Ревью I2: `error` заполняется только когда не прошёл сам `systemctl
    // start` — обновление не начиналось, откатывать было нечего. Обещать
    // откат здесь значило бы соврать о том, чего не было.
    const text = buildPanelUpdateText({
      ...run,
      result: 'failed',
      error: 'sudo: a password is required',
    });

    expect(text).toContain('sudo: a password is required');
    expect(text).toMatch(/Причина:/);
    expect(text).not.toMatch(/откат/i);
    expect(text).toContain('0.19.0');
  });

  it('шлёт в telegram и webhook, если настроены; флаги notify_on_deploy_* не применяются', async () => {
    const db = makeDb();
    setEncryptedSetting(db, 'notify_telegram_token', 'tok');
    setSetting(db, 'notify_telegram_chat_id', '42');
    setEncryptedSetting(db, 'notify_webhook_url', 'https://hooks.example/x');
    setSetting(db, 'notify_on_deploy_success', 'false');
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(url + ' ' + String(init?.body));
      return new Response('{}', { status: 200 });
    });
    await sendPanelUpdateNotification(db, run, { fetchImpl });
    expect(calls.some((c) => c.includes('api.telegram.org'))).toBe(true);
    expect(
      calls.some((c) => c.includes('hooks.example') && c.includes('"type":"panel_update"')),
    ).toBe(true);
  });

  it('без каналов — ничего не шлёт и не бросает', async () => {
    await expect(
      sendPanelUpdateNotification(makeDb(), run, { fetchImpl: vi.fn() }),
    ).resolves.toBeUndefined();
  });
});
