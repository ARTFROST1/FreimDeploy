import { describe, it, expect } from 'vitest';
import { journalTailHeader, journalTailFooter, JOURNAL_TAIL_LINES } from '@fd/shared';
import { classifyDeployLog, deployLogLinesFor } from '../deploy-log-sources';

/**
 * §3.38б. Вкладка «Логи» была одной лентой journalctl; теперь источников
 * четыре, и три из них добываются из уже сохранённого лога деплоя — без
 * единого нового поля в БД. Здесь проверяется ровно тот разбор.
 */

const LOG = [
  '==> Fetching source',
  'Fetched 3 objects',
  '<== Fetching source: 1.2s',
  '==> Installing dependencies',
  'npm warn deprecated foo@1.0.0',
  'added 412 packages',
  '<== Installing dependencies: 31.0s',
  '==> Building release',
  'vite v5 building for production...',
  '<== Building release: 12.4s',
  '==> Writing environment',
  'Wrote 4 env var(s)',
  '<== Writing environment: 0.1s',
  '==> Health check',
  'Health check attempt 2/5 failed',
  journalTailHeader('fd-site', JOURNAL_TAIL_LINES),
  'Aug 30 15:42:01 host fd-site[1]: Error: ENOENT mkdir data/drafts',
  journalTailFooter('fd-site'),
  'Timings: fetch 1.2s, install 31.0s (total 44.7s), failed on healthcheck',
].join('\n');

describe('classifyDeployLog (§3.38б)', () => {
  it('отдаёт вывод install/build во вкладку «сборка»', () => {
    expect(deployLogLinesFor(LOG, 'build')).toEqual([
      '==> Installing dependencies',
      'npm warn deprecated foo@1.0.0',
      'added 412 packages',
      '<== Installing dependencies: 31.0s',
      '==> Building release',
      'vite v5 building for production...',
      '<== Building release: 12.4s',
    ]);
  });

  it('отдаёт блок журнала юнита во вкладку «приложение» вместе с рамкой', () => {
    expect(deployLogLinesFor(LOG, 'app')).toEqual([
      journalTailHeader('fd-site', JOURNAL_TAIL_LINES),
      'Aug 30 15:42:01 host fd-site[1]: Error: ENOENT mkdir data/drafts',
      journalTailFooter('fd-site'),
    ]);
  });

  it('всё остальное — «платформа», включая Timings и строки между шагами', () => {
    expect(deployLogLinesFor(LOG, 'platform')).toEqual([
      '==> Fetching source',
      'Fetched 3 objects',
      '<== Fetching source: 1.2s',
      '==> Writing environment',
      'Wrote 4 env var(s)',
      '<== Writing environment: 0.1s',
      '==> Health check',
      'Health check attempt 2/5 failed',
      'Timings: fetch 1.2s, install 31.0s (total 44.7s), failed on healthcheck',
    ]);
  });

  it('ни одна строка не теряется и порядок сохраняется', () => {
    const all = classifyDeployLog(LOG);
    expect(all.map((l) => l.line)).toEqual(LOG.split('\n'));
  });

  it('понимает посервисные префиксы мультисервисного деплоя', () => {
    const raw = [
      '[web] ==> Building release',
      '[web] vite building',
      '[web] <== Building release: 3.0s',
      '[bot] pip output that is NOT inside a build step',
    ].join('\n');
    expect(deployLogLinesFor(raw, 'build')).toEqual([
      '[web] ==> Building release',
      '[web] vite building',
      '[web] <== Building release: 3.0s',
    ]);
    expect(deployLogLinesFor(raw, 'platform')).toEqual([
      '[bot] pip output that is NOT inside a build step',
    ]);
  });

  it('незакрытый блок журнала не съедает остаток лога молча — он весь «приложение»', () => {
    const raw = [
      '==> Health check',
      journalTailHeader('fd-site', JOURNAL_TAIL_LINES),
      'crash line',
    ].join('\n');
    expect(deployLogLinesFor(raw, 'app')).toEqual([
      journalTailHeader('fd-site', JOURNAL_TAIL_LINES),
      'crash line',
    ]);
  });

  it('пустой и отсутствующий лог — пустой разбор, а не бросок', () => {
    expect(classifyDeployLog(null)).toEqual([]);
    expect(classifyDeployLog('')).toEqual([]);
    expect(classifyDeployLog(undefined)).toEqual([]);
  });

  it('старый лог без единого маркера целиком уходит в «платформу», а не пропадает', () => {
    const raw = 'какая-то старая строка\nи ещё одна';
    expect(deployLogLinesFor(raw, 'platform')).toEqual(['какая-то старая строка', 'и ещё одна']);
    expect(deployLogLinesFor(raw, 'build')).toEqual([]);
  });
});
