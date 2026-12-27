import { describe, it, expect, vi } from 'vitest';

/**
 * The backup form recommends Cloud.ru first (placeholder `https://s3.cloud.ru`,
 * copy names it before Yandex/Timeweb), but every default region in the code
 * was the Yandex form `ru-central1` (no dash). Cloud.ru's S3 rejects that with
 * a 403 AuthorizationHeaderMalformed — "unexpected region, expecting
 * 'ru-central-1'" — so an owner who fills the form exactly as it suggests gets
 * an opaque failure. The fix is a single `DEFAULT_S3_REGION` constant used by
 * both the route's zod default and the service's fallback, so the two can
 * never drift apart again.
 */

vi.mock('../settings-service.js', () => ({
  getSetting: (_db: unknown, k: string) =>
    ({
      backup_s3_endpoint: 'https://s3.cloud.ru',
      backup_s3_bucket: 'fd-backups',
      // backup_s3_region intentionally absent: this is the unfilled-field case.
    })[k] ?? null,
  getDecryptedSetting: (_db: unknown, k: string) =>
    ({
      backup_s3_access_key: 'key-123',
      backup_s3_secret_key: 'SK',
      backup_passphrase: 'pass1234',
    })[k] ?? null,
}));

describe('S3 backup default region', () => {
  it('DEFAULT_S3_REGION is the Cloud.ru region, not the Yandex one', async () => {
    const { DEFAULT_S3_REGION } = await import('../s3-backup-service.js');
    expect(DEFAULT_S3_REGION).toBe('ru-central-1');
  });

  it('getBackupConfig falls back to DEFAULT_S3_REGION when the setting is unfilled', async () => {
    const { getBackupConfig, DEFAULT_S3_REGION } = await import('../s3-backup-service.js');
    const cfg = getBackupConfig({} as never);
    expect(cfg).not.toBeNull();
    expect(cfg?.region).toBe(DEFAULT_S3_REGION);
    expect(cfg?.region).toBe('ru-central-1');
  });

  it('the PUT /config zod default matches the service default (contract, not just a copied literal)', async () => {
    const { DEFAULT_S3_REGION } = await import('../s3-backup-service.js');
    const { configSchema } = await import('../../routes/backups.js');
    const parsed = configSchema.parse({
      endpoint: 'https://s3.cloud.ru',
      bucket: 'fd-backups',
      password: 'current-password',
      // region omitted: exercises the zod .default()
    });
    expect(parsed.region).toBe(DEFAULT_S3_REGION);
  });
});
