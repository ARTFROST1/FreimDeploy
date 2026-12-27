import { describe, it, expect } from 'vitest';
import {
  sameCommit,
  deployLatestAction,
  shouldRetryCommits,
  REBUILD_SAME_COMMIT_CONFIRM,
} from '../deploy-latest';

const SHA_A = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const SHA_B = '0f1e2d3c4b5a69788796a5b4c3d2e1f098765432';

describe('sameCommit', () => {
  it('одинаковые sha — один коммит', () => {
    expect(sameCommit(SHA_A, SHA_A)).toBe(true);
  });

  it('разные sha — разные коммиты', () => {
    expect(sameCommit(SHA_A, SHA_B)).toBe(false);
  });

  it('регистр не считается: GitHub и база могут отдать разный', () => {
    expect(sameCommit(SHA_A.toUpperCase(), SHA_A)).toBe(true);
  });

  it('сокращённая форма совпадает с полной', () => {
    expect(sameCommit(SHA_A.slice(0, 7), SHA_A)).toBe(true);
    expect(sameCommit(SHA_A, SHA_A.slice(0, 12))).toBe(true);
  });

  it('слишком короткий префикс — не доказательство', () => {
    expect(sameCommit(SHA_A.slice(0, 4), SHA_A)).toBe(false);
  });

  it('отсутствующая половина — не совпадение', () => {
    expect(sameCommit(null, SHA_A)).toBe(false);
    expect(sameCommit(SHA_A, undefined)).toBe(false);
    expect(sameCommit(null, null)).toBe(false);
    expect(sameCommit('', '')).toBe(false);
  });
});

describe('deployLatestAction (F-14: одна кнопка вместо двух)', () => {
  it('свежий коммит не задеплоен — деплоим молча', () => {
    expect(deployLatestAction(SHA_B, SHA_A)).toBe('deploy');
  });

  it('проект ещё ни разу не задеплоен — деплоим молча', () => {
    expect(deployLatestAction(null, SHA_A)).toBe('deploy');
  });

  it('последний коммит уже живой — спрашиваем про пересборку', () => {
    expect(deployLatestAction(SHA_A, SHA_A)).toBe('rebuild');
  });

  it('коммитов не знаем (не загрузились / GitHub недоступен) — кнопка делает то, что написано', () => {
    // Диалог «уже задеплоен» без доказательства был бы враньём: спрашивать
    // не о чем, поэтому неизвестность = обычный деплой последнего коммита.
    expect(deployLatestAction(SHA_A, null)).toBe('deploy');
    expect(deployLatestAction(SHA_A, undefined)).toBe('deploy');
  });
});

describe('shouldRetryCommits', () => {
  /** Так ошибки и приезжают из `ui/src/api/client.ts`: Error с code/status. */
  const apiError = (extra: { code?: string; status?: number }) =>
    Object.assign(new Error('boom'), extra);

  it('мёртвый токен GitHub не чинится ретраем', () => {
    expect(shouldRetryCommits(0, apiError({ code: 'GITHUB_AUTH', status: 502 }))).toBe(false);
  });

  it('любой 4xx — тоже наш собственный запрос, а не сбой сети', () => {
    expect(shouldRetryCommits(0, apiError({ status: 404 }))).toBe(false);
    expect(shouldRetryCommits(0, apiError({ status: 403 }))).toBe(false);
  });

  it('5xx и сетевую ошибку пробуем ещё раз, но ровно один', () => {
    expect(shouldRetryCommits(0, apiError({ status: 502 }))).toBe(true);
    expect(shouldRetryCommits(1, apiError({ status: 502 }))).toBe(false);
    expect(shouldRetryCommits(0, new Error('network'))).toBe(true);
  });
});

describe('REBUILD_SAME_COMMIT_CONFIRM', () => {
  it('это опции useRebuildDeploy — имена ключей менять нельзя', () => {
    expect(Object.keys(REBUILD_SAME_COMMIT_CONFIRM).sort()).toEqual([
      'confirmDescription',
      'confirmLabel',
      'confirmTitle',
      'successMessage',
    ]);
  });

  it('диалог честно называет причину и предлагает пересборку', () => {
    expect(REBUILD_SAME_COMMIT_CONFIRM.confirmTitle).toContain('уже задеплоен');
    // Пересборка = сборка без пропуска, поэтому изменённый env вступает в силу —
    // это и есть смысл ветки «пересобрать всё равно» (см. use-rebuild-deploy.ts).
    expect(REBUILD_SAME_COMMIT_CONFIRM.confirmDescription).toContain('переменные окружения');
  });
});
