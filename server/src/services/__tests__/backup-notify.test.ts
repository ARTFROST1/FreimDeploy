import { describe, it, expect, vi } from 'vitest';
import {
  pingDeadman,
  sendAlertWebhook,
  maskUrl,
  alertSignature,
  DEADMAN_URL_SETTING_KEY,
  ALERT_WEBHOOK_URL_SETTING_KEY,
} from '../backup-notify.js';
import type { BackupAlert } from '../backup-health.js';

/**
 * Stage 6, task 3 (docs/superpowers/plans/2026-08-15-backups-stage6-verification.md):
 * outbound deadman ping + alert webhook transport. Both are best-effort —
 * neither is allowed to throw, since a flaky third-party endpoint must never
 * be able to take the scheduler tick down with it (same discipline as
 * runPrune/runDrill never being fatal for their own scheduler ticks).
 */

const ALERT_A: BackupAlert = {
  kind: 'backup_missing',
  serverId: 'srv1',
  instance: 'sites',
  hoursSince: 30,
};
const ALERT_B: BackupAlert = { kind: 'metrics_absent', serverId: 'srv2', instance: 'platform' };

describe('maskUrl', () => {
  it('keeps the origin but hides path/query (where a token typically lives)', () => {
    expect(maskUrl('https://hc-ping.com/11111111-2222-3333-4444-555555555555')).toBe(
      'https://hc-ping.com/***',
    );
    expect(maskUrl('https://hooks.example.com/services/T00/B00/xyzsecret?token=abc')).toBe(
      'https://hooks.example.com/***',
    );
  });

  it('never throws on a malformed URL', () => {
    expect(maskUrl('not a url')).toBe('***');
  });
});

describe('alertSignature', () => {
  it('is stable across reordering (order-independent)', () => {
    expect(alertSignature([ALERT_A, ALERT_B])).toBe(alertSignature([ALERT_B, ALERT_A]));
  });

  it('differs when the alert set actually differs', () => {
    expect(alertSignature([ALERT_A])).not.toBe(alertSignature([ALERT_A, ALERT_B]));
  });

  /**
   * Ровно наоборот прежнему тесту, и это фикс, а не подгонка (аудит слоёв
   * 2026-08-17): hoursSince растёт каждый тик, и пока он входил в подпись,
   * сигнатуры никогда не совпадали — дедуп не подавлял НИЧЕГО, вебхук стрелял
   * каждый час одним и тем же инцидентом. «Не приходил 30 ч» и «не приходил
   * 90 ч» — это ОДИН продолжающийся инцидент, не два.
   */
  it('НЕ меняется от роста числового поля — это тот же инцидент', () => {
    const a: BackupAlert = {
      kind: 'backup_missing',
      serverId: 'srv1',
      instance: 'sites',
      hoursSince: 30,
    };
    const b: BackupAlert = {
      kind: 'backup_missing',
      serverId: 'srv1',
      instance: 'sites',
      hoursSince: 90,
    };
    expect(alertSignature([a])).toBe(alertSignature([b]));
  });

  it('меняется от слоя: инциденты platform и sites одного сервера различимы', () => {
    const a: BackupAlert = {
      kind: 'backup_missing',
      serverId: 'srv1',
      instance: 'sites',
      hoursSince: 30,
    };
    const b: BackupAlert = {
      kind: 'backup_missing',
      serverId: 'srv1',
      instance: 'platform',
      hoursSince: 30,
    };
    expect(alertSignature([a])).not.toBe(alertSignature([b]));
  });

  it('is stable (same) for an identical set called twice', () => {
    expect(alertSignature([ALERT_A, ALERT_B])).toBe(alertSignature([ALERT_A, ALERT_B]));
  });
});

/** Explicit params on every fetch mock so TS infers a real `[url, init?]`
 *  tuple for `.mock.calls` (an inferred zero-arg mock collapses to `[]`). */
type FetchMock = (url: string | URL, init?: RequestInit) => Promise<Response>;

describe('pingDeadman', () => {
  it('calls the configured URL and returns true on a 2xx response', async () => {
    const fetchImpl = vi.fn<FetchMock>(async () => new Response('OK', { status: 200 }));
    const ok = await pingDeadman('https://hc-ping.com/abc-123', { fetchImpl });
    expect(ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url] = fetchImpl.mock.calls[0]!;
    expect(url).toBe('https://hc-ping.com/abc-123');
  });

  it('returns false (never throws) on a non-2xx response', async () => {
    const fetchImpl = vi.fn<FetchMock>(async () => new Response('nope', { status: 500 }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ok = await pingDeadman('https://hc-ping.com/abc-123', { fetchImpl });
    expect(ok).toBe(false);
    warn.mockRestore();
  });

  it('returns false (never throws) when fetch itself rejects (network error, timeout)', async () => {
    const fetchImpl = vi.fn<FetchMock>(async () => {
      throw new Error('ECONNREFUSED');
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ok = await pingDeadman('https://hc-ping.com/abc-123', { fetchImpl });
    expect(ok).toBe(false);
    warn.mockRestore();
  });

  it('never logs the URL unmasked, even on failure', async () => {
    const fetchImpl = vi.fn<FetchMock>(async () => {
      throw new Error('boom');
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await pingDeadman('https://hc-ping.com/super-secret-uuid-token', { fetchImpl });
    const logged = warn.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged.includes('super-secret-uuid-token')).toBe(false);
    warn.mockRestore();
  });

  it('passes an abort signal so a hung endpoint cannot block forever', async () => {
    const fetchImpl = vi.fn<FetchMock>(async (_url, init) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return new Response('OK', { status: 200 });
    });
    await pingDeadman('https://hc-ping.com/abc-123', { fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('sendAlertWebhook', () => {
  it('POSTs a JSON body containing the alerts', async () => {
    const fetchImpl = vi.fn<FetchMock>(async () => new Response('ok', { status: 200 }));
    const ok = await sendAlertWebhook('https://hooks.example.com/x', [ALERT_A], { fetchImpl });
    expect(ok).toBe(true);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe('https://hooks.example.com/x');
    expect(init?.method).toBe('POST');
    const body = JSON.parse(init?.body as string) as { alerts: BackupAlert[] };
    expect(body.alerts).toEqual([ALERT_A]);
  });

  it('returns false (never throws) on a non-2xx response or network error', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetchImpl500 = vi.fn<FetchMock>(async () => new Response('nope', { status: 500 }));
    expect(
      await sendAlertWebhook('https://hooks.example.com/x', [ALERT_A], { fetchImpl: fetchImpl500 }),
    ).toBe(false);

    const fetchImplThrow = vi.fn<FetchMock>(async () => {
      throw new Error('ECONNRESET');
    });
    expect(
      await sendAlertWebhook('https://hooks.example.com/x', [ALERT_A], {
        fetchImpl: fetchImplThrow,
      }),
    ).toBe(false);
    err.mockRestore();
  });

  it('deduplicates: does not resend the exact same alert set twice in a row', async () => {
    const fetchImpl = vi.fn(async () => new Response('ok', { status: 200 }));
    const dedupState = { lastSentSignature: null as string | null };

    const first = await sendAlertWebhook('https://hooks.example.com/x', [ALERT_A], {
      fetchImpl,
      dedupState,
    });
    const second = await sendAlertWebhook('https://hooks.example.com/x', [ALERT_A], {
      fetchImpl,
      dedupState,
    });

    expect(first).toBe(true);
    expect(second).toBe(false); // suppressed — identical to what was already sent
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('resends when the alert set changes (new alert appears, or an old one clears)', async () => {
    const fetchImpl = vi.fn(async () => new Response('ok', { status: 200 }));
    const dedupState = { lastSentSignature: null as string | null };

    await sendAlertWebhook('https://hooks.example.com/x', [ALERT_A], { fetchImpl, dedupState });
    await sendAlertWebhook('https://hooks.example.com/x', [ALERT_A, ALERT_B], {
      fetchImpl,
      dedupState,
    });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('never logs the webhook URL unmasked, even on failure', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetchImpl = vi.fn(async () => {
      throw new Error('boom');
    });
    await sendAlertWebhook('https://hooks.example.com/services/T00/B00/secret-token', [ALERT_A], {
      fetchImpl,
    });
    const logged = err.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged.includes('secret-token')).toBe(false);
    err.mockRestore();
  });
});

describe('setting keys', () => {
  it('are distinct, stable strings (route + scheduler must agree on the same key)', () => {
    expect(DEADMAN_URL_SETTING_KEY).toBe('backup_deadman_url');
    expect(ALERT_WEBHOOK_URL_SETTING_KEY).toBe('backup_alert_webhook_url');
    expect(DEADMAN_URL_SETTING_KEY).not.toBe(ALERT_WEBHOOK_URL_SETTING_KEY);
  });
});
