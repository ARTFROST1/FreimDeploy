import { describe, it, expect } from 'vitest';
import { provisionBackupSchema } from '../backup-provision.js';

/**
 * BKP-F5, живой прогон 2026-08-16: провижининг упал сообщением уровня
 * shell-скрипта — «fd-backup-config: line 2: value of AWS_ACCESS_KEY_ID must
 * be printable ASCII without spaces». Причина оказалась не в ключе, а в
 * невидимом хвосте, который приехал вместе с ним при копировании из консоли
 * Cloud.ru. Панель обязана срезать артефакты вставки сама и, если после
 * этого значение всё равно непригодно, сказать об этом человеческим текстом
 * ДО того, как отправит его root-хелперу на чужом сервере.
 */

const VALID = {
  endpoint: 'https://s3.cloud.ru',
  region: 'ru-central-1',
  bucket: 'fd-backups-srv-1',
  accessKey: 'tenant-abc:key-123',
  secretKey: 'SGVsbG8gd29ybGQ=',
  password: 'admin-password',
};

describe('provisionBackupSchema — учётки S3', () => {
  it('принимает нормальные значения без изменений', () => {
    const parsed = provisionBackupSchema.parse(VALID);
    expect(parsed.accessKey).toBe(VALID.accessKey);
    expect(parsed.secretKey).toBe(VALID.secretKey);
  });

  it.each([
    ['хвостовой пробел', 'tenant-abc:key-123 '],
    ['ведущий пробел', ' tenant-abc:key-123'],
    ['перевод строки', 'tenant-abc:key-123\n'],
    ['табуляция', '\ttenant-abc:key-123'],
    ['неразрывный пробел (частый гость веб-консолей)', 'tenant-abc:key-123 '],
  ])('срезает %s вместо того, чтобы падать', (_label, dirty) => {
    const parsed = provisionBackupSchema.parse({ ...VALID, accessKey: dirty });
    expect(parsed.accessKey).toBe('tenant-abc:key-123');
  });

  it('отвергает пробел ВНУТРИ ключа понятным текстом, а не молча его склеивает', () => {
    const result = provisionBackupSchema.safeParse({
      ...VALID,
      accessKey: 'tenant abc:key-123',
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]!.message).toMatch(/пробел|непечатн/i);
    }
  });

  it('отвергает непечатный символ в секрете', () => {
    const result = provisionBackupSchema.safeParse({ ...VALID, secretKey: 'abcdef' });
    expect(result.success).toBe(false);
  });

  it('пустое значение после обрезки — по-прежнему ошибка', () => {
    expect(provisionBackupSchema.safeParse({ ...VALID, accessKey: '   ' }).success).toBe(false);
  });

  it('набор символов совпадает с тем, что проверяет fd-backup-config (VALUE_RE)', () => {
    // Всё, что печатное и без пробелов, панель обязана пропускать: иначе она
    // отвергнет ключ, который хелпер принял бы. Границы диапазона [!-~].
    const edges = ['!', '~', 'a:b/c+d=e', 'A1_-.~'];
    for (const key of edges) {
      expect(provisionBackupSchema.safeParse({ ...VALID, accessKey: key }).success).toBe(true);
    }
  });
});
