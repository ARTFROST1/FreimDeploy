import { describe, it, expect, vi, beforeEach } from 'vitest';
import { resolveLatestCommit } from '../deploy-service.js';
import * as gitService from '../git-service.js';
import * as repoCredentials from '../repo-credentials.js';
import type { DbClient } from '@fd/db';

const PROJECT = { repoUrl: 'https://github.com/acme/demo', branch: 'main' };

describe('resolveLatestCommit', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('returns the newest commit sha and message', async () => {
    vi.spyOn(repoCredentials, 'resolveGithubToken').mockResolvedValue('fake-pat');
    vi.spyOn(gitService, 'getCommits').mockResolvedValue([
      { sha: 'abc123', message: 'Fix header', author: 'a', date: '2026-07-22' },
    ]);

    const result = await resolveLatestCommit({} as DbClient, PROJECT);

    expect(result).toEqual({ sha: 'abc123', message: 'Fix header' });
  });

  it('throws when the repository has no commits', async () => {
    vi.spyOn(repoCredentials, 'resolveGithubToken').mockResolvedValue(undefined);
    vi.spyOn(gitService, 'getCommits').mockResolvedValue([]);

    await expect(resolveLatestCommit({} as DbClient, PROJECT)).rejects.toThrow(
      'No commits found in repository',
    );
  });

  // QA F-7: «Задеплоить последний» (and the CMS-portal redeploy that shares
  // this function) read the PAT directly, so it broke on an install whose
  // GitHub App covered every repo but whose PAT was stale.
  it('authenticates with the GitHub App installation token, not the PAT', async () => {
    const resolve = vi
      .spyOn(repoCredentials, 'resolveGithubToken')
      .mockResolvedValue('ghs_installation');
    const getCommits = vi
      .spyOn(gitService, 'getCommits')
      .mockResolvedValue([
        { sha: 'abc123', message: 'Fix header', author: 'a', date: '2026-07-22' },
      ]);

    await resolveLatestCommit({} as DbClient, PROJECT);

    expect(resolve).toHaveBeenCalledWith(expect.anything(), PROJECT.repoUrl);
    expect(getCommits).toHaveBeenCalledWith(PROJECT.repoUrl, 'main', 'ghs_installation', {
      skipCache: true,
    });
  });

  // CMS-F31: эта функция отвечает на вопрос «какой коммит деплоить», и
  // 60-секундный кэш getCommits означал здесь молчаливую публикацию
  // ПРЕДЫДУЩЕГО состояния. Две правки контента подряд из CMS-портала
  // укладываются в это окно легко; очередь схлопывает оба деплоя в пересборку
  // одного SHA, панель рапортует «успех», а сайт остаётся позади репозитория —
  // и следующего триггера уже не будет. Воспроизведено на стенде 2026-08-31.
  it('ходит МИМО кэша: деплоить надо HEAD, а не то, что лежало минуту назад', async () => {
    vi.spyOn(repoCredentials, 'resolveGithubToken').mockResolvedValue('fake-pat');
    const getCommits = vi
      .spyOn(gitService, 'getCommits')
      .mockResolvedValue([
        { sha: 'abc123', message: 'Fix header', author: 'a', date: '2026-07-22' },
      ]);

    await resolveLatestCommit({} as DbClient, PROJECT);

    expect(getCommits).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      { skipCache: true },
    );
  });
});
