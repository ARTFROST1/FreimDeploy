import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { runSnapshotCli } from '../../../scripts/fd-snapshot.js';

const ROOT = resolve(import.meta.dirname, '../../../..');

let root: string;
let logSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fd-snapshot-cli-'));
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  logSpy.mockRestore();
  errorSpy.mockRestore();
});

function makeDb(path: string): void {
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.exec('CREATE TABLE t (v TEXT)');
  db.prepare('INSERT INTO t (v) VALUES (?)').run('seed');
  db.close();
}

function loggedJson(): { ok: boolean; files: number; skew_seconds: number; manifest: string } {
  expect(logSpy).toHaveBeenCalledTimes(1);
  return JSON.parse(logSpy.mock.calls[0]?.[0] as string);
}

describe('runSnapshotCli', () => {
  it('fails with --out missing, before touching anything', async () => {
    const code = await runSnapshotCli(['--database-path', join(root, 'data.db')]);

    expect(code).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/--out/));
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('snapshots data.db alone when no optional sources are present, prints one JSON line', async () => {
    const dbPath = join(root, 'data.db');
    makeDb(dbPath);
    const out = join(root, 'staging');
    const missingPortalDir = join(root, 'no-such-portal-dir');

    const code = await runSnapshotCli([
      '--out',
      out,
      '--database-path',
      dbPath,
      '--portal-dir',
      missingPortalDir,
      '--no-mtls',
    ]);

    expect(code).toBe(0);
    expect(errorSpy).not.toHaveBeenCalled();
    expect(existsSync(join(out, 'data.db'))).toBe(true);
    expect(existsSync(join(out, 'manifest.json'))).toBe(true);
    expect(existsSync(join(out, 'portal'))).toBe(false);

    const parsed = loggedJson();
    expect(parsed.ok).toBe(true);
    expect(parsed.files).toBe(2); // data.db + manifest.json
    expect(parsed.skew_seconds).toBeGreaterThanOrEqual(0);
    expect(parsed.manifest).toBe(join(out, 'manifest.json'));

    const manifest = JSON.parse(readFileSync(parsed.manifest, 'utf8'));
    expect(manifest.db.map((d: { path: string }) => d.path)).toEqual(['data.db']);
  });

  it('fails cleanly with a readable message when portal.db has no paired portal.env', async () => {
    const dbPath = join(root, 'data.db');
    makeDb(dbPath);
    const portalDir = join(root, 'portal-src');
    mkdirSync(portalDir, { recursive: true });
    makeDb(join(portalDir, 'portal.db'));
    // Deliberately no portal.env alongside it.
    const out = join(root, 'staging');

    const code = await runSnapshotCli([
      '--out',
      out,
      '--database-path',
      dbPath,
      '--portal-dir',
      portalDir,
      '--no-mtls',
    ]);

    expect(code).toBe(1);
    expect(logSpy).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(expect.stringMatching(/portal\.env/));
  });

  it('picks up a real portal pairing when present', async () => {
    const dbPath = join(root, 'data.db');
    makeDb(dbPath);
    const portalDir = join(root, 'portal-src');
    mkdirSync(portalDir, { recursive: true });
    makeDb(join(portalDir, 'portal.db'));
    writeFileSync(join(portalDir, 'portal.env'), 'PORTAL_ENCRYPTION_KEY=xyz');
    const out = join(root, 'staging');

    const code = await runSnapshotCli([
      '--out',
      out,
      '--database-path',
      dbPath,
      '--portal-dir',
      portalDir,
      '--no-mtls',
    ]);

    expect(code).toBe(0);
    expect(existsSync(join(out, 'portal', 'portal.db'))).toBe(true);
    expect(existsSync(join(out, 'portal', 'portal.env'))).toBe(true);

    const parsed = loggedJson();
    expect(parsed.ok).toBe(true);
    expect(parsed.files).toBe(4); // data.db, portal/portal.db, portal/portal.env, manifest.json
  });

  // --mtls-dir exercises the same branch --database-path/--portal-dir take
  // when the flag is given explicitly, INSTEAD OF the (untestable-without-root)
  // literal default '/etc/frostdeploy/mtls'. What actually needs proving is the
  // ternary in fd-snapshot.ts: `hasFlag('no-mtls') ? null : existingOrNull(...)`
  // — a silently-flipped condition there would make BOTH of the following
  // tests fail (present-and-copied would come out empty; suppressed-and-empty
  // would come out copied), which a single "--no-mtls always" test (the one
  // this replaced) could never catch since it only ever exercised the `null`
  // arm.
  it('copies the mtls directory into staging and the manifest when --mtls-dir points at a real one', async () => {
    const dbPath = join(root, 'data.db');
    makeDb(dbPath);
    const mtlsDir = join(root, 'mtls-src');
    mkdirSync(mtlsDir, { recursive: true });
    writeFileSync(join(mtlsDir, 'ca.crt'), 'cert bytes');
    const out = join(root, 'staging');

    const code = await runSnapshotCli([
      '--out',
      out,
      '--database-path',
      dbPath,
      '--portal-dir',
      join(root, 'no-such-portal-dir'),
      '--mtls-dir',
      mtlsDir,
    ]);

    expect(code).toBe(0);
    expect(readFileSync(join(out, 'mtls', 'ca.crt'), 'utf8')).toBe('cert bytes');

    const parsed = loggedJson();
    expect(parsed.ok).toBe(true);
    expect(parsed.files).toBe(3); // data.db, mtls/ca.crt, manifest.json

    const manifest = JSON.parse(readFileSync(parsed.manifest, 'utf8'));
    expect(manifest.files.map((f: { path: string }) => f.path)).toContain('mtls/ca.crt');
  });

  it('--no-mtls skips the mtls directory even when --mtls-dir points at a real one', async () => {
    const dbPath = join(root, 'data.db');
    makeDb(dbPath);
    const mtlsDir = join(root, 'mtls-src');
    mkdirSync(mtlsDir, { recursive: true });
    writeFileSync(join(mtlsDir, 'ca.crt'), 'cert bytes');
    const out = join(root, 'staging');

    const code = await runSnapshotCli([
      '--out',
      out,
      '--database-path',
      dbPath,
      '--portal-dir',
      join(root, 'no-such-portal-dir'),
      '--mtls-dir',
      mtlsDir,
      '--no-mtls',
    ]);

    expect(code).toBe(0);
    expect(existsSync(join(out, 'mtls'))).toBe(false);

    const parsed = loggedJson();
    expect(parsed.ok).toBe(true);
    expect(parsed.files).toBe(2); // data.db, manifest.json — no mtls
  });
});

describe('fd-snapshot — bundle and CLI wiring', () => {
  it('build/bundle.mjs registers fd-snapshot next to reset-password/reencrypt/provision', () => {
    const text = readFileSync(resolve(ROOT, 'build/bundle.mjs'), 'utf8');
    expect(text).toMatch(/server\/scripts\/fd-snapshot\.ts/);
    expect(text).toMatch(/dist\/bundle\/tools\/fd-snapshot\.js/);
  });

  it('scripts/dist/frostdeploy has a `snapshot` verb that runs the bundled tool', () => {
    const text = readFileSync(resolve(ROOT, 'scripts/dist/frostdeploy'), 'utf8');
    expect(text).toMatch(/\bsnapshot\)/);
    expect(text).toMatch(/tools\/fd-snapshot\.js/);
  });
});

/**
 * BKP-F11, живой прогон 2026-08-16: снимок платформы с бэкап-агента падал с
 * «unable to open database file». Агент зовёт инструмент напрямую и, в отличие
 * от `frostdeploy snapshot`, НЕ делает `. /opt/frostdeploy/.env` — и не должен:
 * `source` чужого файла в процесс с CAP_DAC_READ_SEARCH это исполнение чужого
 * кода. Без DATABASE_PATH инструмент искал `./data.db` относительно cwd (у
 * systemd это `/`), то есть ночной снимок панели не снимался вовсе.
 */
describe('runSnapshotCli — откуда берётся путь к базе панели', () => {
  const withEnv = async (
    vars: Record<string, string | undefined>,
    body: () => Promise<void>,
  ): Promise<void> => {
    const saved = { ...process.env };
    Object.assign(process.env, vars);
    for (const [k, v] of Object.entries(vars)) if (v === undefined) delete process.env[k];
    try {
      await body();
    } finally {
      process.env = saved;
    }
  };

  it('читает DATABASE_PATH из .env панели, когда в окружении его нет', async () => {
    const dbPath = join(root, 'panel.db');
    makeDb(dbPath);
    const envFile = join(root, 'panel.env');
    writeFileSync(envFile, `PORT=3000\nDATABASE_PATH=${dbPath}\nNODE_ENV=production\n`);
    const out = join(root, 'staging');

    await withEnv({ DATABASE_PATH: undefined }, async () => {
      const code = await runSnapshotCli([
        '--out',
        out,
        '--env-path',
        envFile,
        '--portal-dir',
        join(root, 'no-portal'),
        '--no-mtls',
      ]);
      expect(code).toBe(0);
    });

    expect(existsSync(join(out, 'data.db'))).toBe(true);
  });

  it.each([
    ['в кавычках', (p: string) => `DATABASE_PATH="${p}"\n`],
    ['с export', (p: string) => `export DATABASE_PATH=${p}\n`],
    ['с пробелами вокруг =', (p: string) => `DATABASE_PATH = ${p}\n`],
    ['переопределён ниже', (p: string) => `DATABASE_PATH=/wrong/one.db\nDATABASE_PATH=${p}\n`],
  ])('разбирает форму записи: %s', async (_label, render) => {
    const dbPath = join(root, 'panel.db');
    makeDb(dbPath);
    const envFile = join(root, 'panel.env');
    writeFileSync(envFile, render(dbPath));
    const out = join(root, 'staging');

    await withEnv({ DATABASE_PATH: undefined }, async () => {
      const code = await runSnapshotCli([
        '--out',
        out,
        '--env-path',
        envFile,
        '--portal-dir',
        join(root, 'no-portal'),
        '--no-mtls',
      ]);
      expect(code).toBe(0);
    });
    expect(existsSync(join(out, 'data.db'))).toBe(true);
  });

  it('--database-path сильнее и окружения, и .env — явное побеждает', async () => {
    const wanted = join(root, 'wanted.db');
    makeDb(wanted);
    const envFile = join(root, 'panel.env');
    writeFileSync(envFile, `DATABASE_PATH=${join(root, 'from-env-file.db')}\n`);
    const out = join(root, 'staging');

    await withEnv({ DATABASE_PATH: join(root, 'from-environment.db') }, async () => {
      const code = await runSnapshotCli([
        '--out',
        out,
        '--database-path',
        wanted,
        '--env-path',
        envFile,
        '--portal-dir',
        join(root, 'no-portal'),
        '--no-mtls',
      ]);
      expect(code).toBe(0);
    });

    // Ни одного из двух отвергнутых путей не существует — если бы победил не
    // тот, снимок бы упал, а не молча снял «что-то».
    expect(existsSync(join(out, 'data.db'))).toBe(true);
  });
});

/**
 * §6.17 — тот же класс, что BKP-F11, но про ПОРТАЛ.
 *
 * `FD_PORTAL_DATA_DIR` (панель) и `PORTAL_UPLOADS_DIR` (портал) настраиваемы,
 * а снимок брал оба места литералами `/var/lib/frostdeploy-portal` и
 * `<portalDir>/uploads`. Хост, у которого портал или его загрузки вынесены на
 * отдельный том, ТИХО терял портал из бэкапа — и снимок при этом зелёный,
 * потому что «нет каталога портала» это законное состояние (хост без CMS).
 * Отсутствие данных и отсутствие настройки выглядели одинаково.
 */
describe('runSnapshotCli — откуда берётся портал и его загрузки (§6.17)', () => {
  const withEnv = async (
    vars: Record<string, string | undefined>,
    body: () => Promise<void>,
  ): Promise<void> => {
    const saved = { ...process.env };
    Object.assign(process.env, vars);
    for (const [k, v] of Object.entries(vars)) if (v === undefined) delete process.env[k];
    try {
      await body();
    } finally {
      process.env = saved;
    }
  };

  /** Портал на НЕстандартном месте: база, её env и один файл загрузок. */
  function makePortal(dir: string, opts: { uploadsDir?: string } = {}): void {
    mkdirSync(dir, { recursive: true });
    makeDb(join(dir, 'portal.db'));
    const lines = ['PORTAL_ENCRYPTION_KEY=deadbeef'];
    if (opts.uploadsDir) lines.push(`PORTAL_UPLOADS_DIR=${opts.uploadsDir}`);
    writeFileSync(join(dir, 'portal.env'), lines.join('\n') + '\n');
    const uploads = opts.uploadsDir ?? join(dir, 'uploads');
    mkdirSync(join(uploads, 'client-1'), { recursive: true });
    writeFileSync(join(uploads, 'client-1', 'photo.jpg'), 'bytes');
  }

  it('берёт FD_PORTAL_DATA_DIR из .env панели, когда флага нет', async () => {
    const dbPath = join(root, 'data.db');
    makeDb(dbPath);
    const portalDir = join(root, 'elsewhere-portal');
    makePortal(portalDir);
    const envFile = join(root, 'panel.env');
    writeFileSync(envFile, `DATABASE_PATH=${dbPath}\nFD_PORTAL_DATA_DIR=${portalDir}\n`);
    const out = join(root, 'staging');

    await withEnv({ FD_PORTAL_DATA_DIR: undefined, PORTAL_UPLOADS_DIR: undefined }, async () => {
      expect(await runSnapshotCli(['--out', out, '--env-path', envFile, '--no-mtls'])).toBe(0);
    });

    expect(existsSync(join(out, 'portal', 'portal.db'))).toBe(true);
    expect(existsSync(join(out, 'portal', 'portal.env'))).toBe(true);
    expect(existsSync(join(out, 'portal', 'uploads', 'client-1', 'photo.jpg'))).toBe(true);
  });

  it('берёт FD_PORTAL_DATA_DIR из окружения', async () => {
    const dbPath = join(root, 'data.db');
    makeDb(dbPath);
    const portalDir = join(root, 'env-portal');
    makePortal(portalDir);
    const out = join(root, 'staging');

    await withEnv({ FD_PORTAL_DATA_DIR: portalDir, PORTAL_UPLOADS_DIR: undefined }, async () => {
      expect(await runSnapshotCli(['--out', out, '--database-path', dbPath, '--no-mtls'])).toBe(0);
    });

    expect(existsSync(join(out, 'portal', 'portal.db'))).toBe(true);
  });

  it('берёт PORTAL_UPLOADS_DIR из portal.env — загрузки на отдельном томе', async () => {
    const dbPath = join(root, 'data.db');
    makeDb(dbPath);
    const portalDir = join(root, 'portal');
    const uploads = join(root, 'volume', 'uploads');
    makePortal(portalDir, { uploadsDir: uploads });
    const out = join(root, 'staging');

    await withEnv({ FD_PORTAL_DATA_DIR: undefined, PORTAL_UPLOADS_DIR: undefined }, async () => {
      expect(
        await runSnapshotCli([
          '--out',
          out,
          '--database-path',
          dbPath,
          '--portal-dir',
          portalDir,
          '--no-mtls',
        ]),
      ).toBe(0);
    });

    // Файл лежит ВНЕ portalDir, и до §6.17 в снимок он не попадал вовсе.
    expect(existsSync(join(out, 'portal', 'uploads', 'client-1', 'photo.jpg'))).toBe(true);
  });

  it('без настройки считает <portalDir>/uploads, как раньше', async () => {
    const dbPath = join(root, 'data.db');
    makeDb(dbPath);
    const portalDir = join(root, 'portal');
    makePortal(portalDir);
    const out = join(root, 'staging');

    await withEnv({ FD_PORTAL_DATA_DIR: undefined, PORTAL_UPLOADS_DIR: undefined }, async () => {
      expect(
        await runSnapshotCli([
          '--out',
          out,
          '--database-path',
          dbPath,
          '--portal-dir',
          portalDir,
          '--no-mtls',
        ]),
      ).toBe(0);
    });

    expect(existsSync(join(out, 'portal', 'uploads', 'client-1', 'photo.jpg'))).toBe(true);
  });
});
