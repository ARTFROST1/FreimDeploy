import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * У бэкапов один дом (спека 2026-09-06-panel-ia, решение 5). До волны 4
 * `runServerBackup` и `fetchServerBackupStatus` звались с ДВУХ страниц, а
 * настройка (S3-ключи) жила диалогом на списке серверов.
 */
const REPO = resolve(import.meta.dirname, '../../../..');
const read = (rel: string) => readFileSync(resolve(REPO, rel), 'utf8');

describe('бэкапы — один дом', () => {
  it('provisionServerBackup зовётся только из диалога, диалог — только из матрицы', () => {
    expect(read('ui/src/components/backup-provision-dialog.tsx')).toContain(
      'provisionServerBackup(',
    );
    expect(read('ui/src/pages/servers.tsx')).not.toContain('provisionServerBackup');
    expect(read('ui/src/pages/backups.tsx')).toContain('<BackupProvisionDialog');
  });
  it('запуск снимка — только со страницы бэкапов', () => {
    expect(read('ui/src/pages/servers.tsx')).not.toContain('runServerBackup');
    expect(read('ui/src/pages/server-overview.tsx')).not.toContain('runServerBackup');
    expect(read('ui/src/pages/backups.tsx')).toContain('runServerBackup(');
  });
  it('список и обзор сервера ПОКАЗЫВАЮТ здоровье и ведут на страницу бэкапов', () => {
    for (const f of ['ui/src/pages/servers.tsx', 'ui/src/pages/server-overview.tsx']) {
      expect(read(f), f).toContain('fetchServerBackupStatus(');
      expect(read(f), f).toContain('to="/settings/backups"');
    }
  });
});
