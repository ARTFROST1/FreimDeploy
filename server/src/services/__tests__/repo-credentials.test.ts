import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { DbClient } from '@fd/db';

vi.mock('../settings-service.js', () => ({
  getGithubPat: vi.fn(() => 'ghp_from_settings'),
}));

vi.mock('../github-app-service.js', () => ({
  getGithubApp: vi.fn(() => null),
  getInstallationToken: vi.fn(async () => 'ghs_installation'),
  // §4.3: предикат «видит ли установка этот репозиторий» развёрнут в поиск
  // самой строки — в ней лежит числовой id, который панель попутно
  // запоминает. Здесь это ещё и шов: тест мокает то, что код реально зовёт.
  resolveInstallationRepo: vi.fn(async () => INSTALLATION_REPO),
  canonicalGithubRepo: (value: string) => value.replace(/^https:\/\/github\.com\//, ''),
}));

vi.mock('../repo-identity.js', () => ({
  rememberGithubRepoId: vi.fn(),
}));

import {
  PatCredentialProvider,
  GithubAppCredentialProvider,
  resolveGithubToken,
} from '../repo-credentials.js';
import { getGithubPat } from '../settings-service.js';
import {
  getGithubApp,
  getInstallationToken,
  resolveInstallationRepo,
} from '../github-app-service.js';
import { rememberGithubRepoId } from '../repo-identity.js';

const db = {} as DbClient;
const REPO = 'https://github.com/acme/demo';
/** Строка из списка установки — ровно в той форме, что отдаёт GitHub. */
const INSTALLATION_REPO = {
  id: 555,
  fullName: 'acme/demo',
  private: false,
  defaultBranch: 'main',
};

const patMock = vi.mocked(getGithubPat);
const appMock = vi.mocked(getGithubApp);
const tokenMock = vi.mocked(getInstallationToken);
const repoMock = vi.mocked(resolveInstallationRepo);
const rememberMock = vi.mocked(rememberGithubRepoId);

/** An installed App row — only the two fields the precedence logic reads. */
function installedApp() {
  return { installationId: 42 } as never;
}

describe('PatCredentialProvider', () => {
  beforeEach(() => {
    patMock.mockReturnValue('ghp_from_settings');
  });

  it('delegates to the stored PAT', () => {
    const provider = new PatCredentialProvider(db);
    expect(provider.getCloneToken()).toBe('ghp_from_settings');
    expect(getGithubPat).toHaveBeenCalled();
  });
});

// QA F-7: the App was wired into the deploy pipeline's clone only. Every other
// GitHub call read the PAT directly, so a bogus PAT broke commits/branches/
// detection/redeploy on an install where a working App covered every repo.
// `resolveGithubToken` is the ONE precedence point all of them now share.
describe('resolveGithubToken', () => {
  beforeEach(() => {
    patMock.mockReturnValue('ghp_from_settings');
    appMock.mockReturnValue(null);
    repoMock.mockResolvedValue(INSTALLATION_REPO);
    rememberMock.mockClear();
    tokenMock.mockResolvedValue('ghs_installation');
    tokenMock.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('prefers the installation token when the App is installed and sees the repo', async () => {
    appMock.mockReturnValue(installedApp());
    await expect(resolveGithubToken(db, REPO)).resolves.toBe('ghs_installation');
  });

  it('falls back to the PAT when no App is configured', async () => {
    await expect(resolveGithubToken(db, REPO)).resolves.toBe('ghp_from_settings');
    expect(getInstallationToken).not.toHaveBeenCalled();
  });

  it('falls back to the PAT when the App cannot see this repo', async () => {
    appMock.mockReturnValue(installedApp());
    repoMock.mockResolvedValue(null);
    await expect(resolveGithubToken(db, REPO)).resolves.toBe('ghp_from_settings');
    expect(getInstallationToken).not.toHaveBeenCalled();
  });

  it('falls back to the PAT and warns loudly when the App side throws', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    appMock.mockReturnValue(installedApp());
    repoMock.mockRejectedValue(new Error('private key revoked'));

    await expect(resolveGithubToken(db, REPO)).resolves.toBe('ghp_from_settings');
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]![0]);
    expect(line).toContain('acme/demo');
    expect(line).toContain('private key revoked');
    // Never the credential material itself.
    expect(line).not.toContain('ghp_from_settings');
    expect(line).not.toContain('ghs_installation');
  });

  /**
   * §4.3. Засев числовой личности репозитория висит именно здесь не ради
   * удобства: сюда приходит КАЖДОЕ обращение панели к GitHub, а нужная строка
   * уже найдена в закэшированном списке установки — значит id достаётся
   * бесплатно, без единого лишнего запроса наружу, и притом ДО того, как
   * репозиторий кто-нибудь перенесёт.
   */
  it('попутно запоминает числовой id репозитория — бесплатно, из уже найденной строки', async () => {
    appMock.mockReturnValue(installedApp());

    await resolveGithubToken(db, REPO);

    expect(rememberMock).toHaveBeenCalledWith(db, { repoId: 555, fullName: 'acme/demo' });
  });

  it('засев не имеет права стоить кредов: падение записи глотается', async () => {
    appMock.mockReturnValue(installedApp());
    rememberMock.mockImplementation(() => {
      throw new Error('database is locked');
    });

    await expect(resolveGithubToken(db, REPO)).resolves.toBe('ghs_installation');
  });

  it('репозитория нет в установке — запоминать нечего', async () => {
    appMock.mockReturnValue(installedApp());
    repoMock.mockResolvedValue(null);

    await resolveGithubToken(db, REPO);

    expect(rememberMock).not.toHaveBeenCalled();
  });

  it('resolves to undefined when neither an App nor a PAT is configured', async () => {
    patMock.mockReturnValue(undefined);
    await expect(resolveGithubToken(db, REPO)).resolves.toBeUndefined();
  });
});

describe('GithubAppCredentialProvider', () => {
  beforeEach(() => {
    patMock.mockReturnValue('ghp_from_settings');
    appMock.mockReturnValue(null);
    repoMock.mockResolvedValue(INSTALLATION_REPO);
    rememberMock.mockClear();
    tokenMock.mockResolvedValue('ghs_installation');
  });

  it('wraps the same resolution the rest of the panel uses', async () => {
    appMock.mockReturnValue(installedApp());
    await expect(new GithubAppCredentialProvider(db).resolveRepoCredentials(REPO)).resolves.toEqual(
      {
        username: 'x-access-token',
        password: 'ghs_installation',
      },
    );
  });

  it('returns undefined when nothing is configured at all', async () => {
    patMock.mockReturnValue(undefined);
    await expect(
      new GithubAppCredentialProvider(db).resolveRepoCredentials(REPO),
    ).resolves.toBeUndefined();
  });
});
