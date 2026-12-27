import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { redactSecrets, redactValues } from '../spawn';
import { LocalExecutor } from '../local';

describe('redactSecrets', () => {
  it('strips Basic auth credentials', () => {
    expect(redactSecrets('http.extraHeader=Authorization: Basic eC1hY2Nlc3M6Z2hwX3h5eg==')).toBe(
      'http.extraHeader=Authorization: Basic ***',
    );
  });

  it('strips GitHub token literals', () => {
    expect(redactSecrets('fatal: url https://github.com x github_pat_11ABCDEF_secret')).toContain(
      'github_pat_***',
    );
    expect(redactSecrets('token ghp_abc123DEF')).toBe('token ghp_***');
  });

  it('strips credentials embedded in URLs', () => {
    expect(redactSecrets('cloning https://token123@github.com/a/b')).toBe(
      'cloning https://***@github.com/a/b',
    );
  });

  it('error messages from failed commands are redacted end-to-end', async () => {
    const local = new LocalExecutor();
    await expect(
      local.exec('git', [
        '-c',
        'http.extraHeader=Authorization: Basic c2VjcmV0dG9rZW4=',
        'ls-remote',
        'https://127.0.0.1:1/nonexistent',
      ]),
    ).rejects.toThrow(/Basic \*\*\*/);
  });

  it('strips AWS keys, PEM blocks and bearer-style tokens', () => {
    expect(redactSecrets('key AKIAIOSFODNN7EXAMPLE here')).toBe('key AKIA*** here');
    expect(redactSecrets('slack xoxb-123-abc-DEF')).toBe('slack xox***');
    expect(redactSecrets('openai sk-abcdefghijklmnopqrstuvwx')).toBe('openai sk-***');
    expect(redactSecrets('Authorization: Bearer eyJhbGciOi.payload.sig')).toBe(
      'Authorization: Bearer ***',
    );
    const pem =
      'note\n-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEA\nAAAA\n-----END OPENSSH PRIVATE KEY-----\ntail';
    const out = redactSecrets(pem);
    expect(out).not.toContain('b3BlbnNzaC1rZXktdjEA');
    expect(out).toContain('tail');
  });

  it('handles many unmatched PEM starts in linear time', () => {
    const hostile = `${'-----BEGIN OPENSSH PRIVATE KEY-----\n'.repeat(20_000)}tail`;
    const started = performance.now();
    expect(redactSecrets(hostile)).toContain('-----BEGIN OPENSSH PRIVATE KEY-----');
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  // The timeout branch was the ONE reject path that skipped redaction, and its
  // message reaches deployments.error → SSE → the portal status route, i.e. a
  // CMS client could read the platform PAT (AUDIT C-4).
  //
  // `sh -c 'sleep 30 & wait'` rather than an unreachable host: it is the same
  // shape as the real hazard (a child that outlives its parent while still
  // holding the inherited stdout pipe) and it takes the timeout path on every
  // platform. The earlier version pointed at a blackholed IP, which failed fast
  // on macOS — so it exercised the ordinary failure path locally and only hit
  // the timeout path in CI, where it hung.
  const TIMEOUT_MS = 300;

  it('redacts the timeout message, not just the failure message', async () => {
    const local = new LocalExecutor();
    await expect(
      local.exec('sh', ['-c', 'sleep 30 & wait', '--', 'Authorization: Basic c2VjcmV0dG9rZW4='], {
        timeout: TIMEOUT_MS,
      }),
    ).rejects.toThrow(/Basic \*\*\*/);
  });

  // Settlement must not wait for the stdio pipes to close. A grandchild holding
  // them open used to leave the promise pending forever: a hung `git clone` or
  // `npm install` produced no error and no rollback, just a deployment stuck
  // until the panel was restarted.
  it('rejects promptly on timeout even when a grandchild holds the pipes open', async () => {
    const local = new LocalExecutor();
    const started = Date.now();

    await expect(
      local.exec('sh', ['-c', 'sleep 30 & wait'], { timeout: TIMEOUT_MS }),
    ).rejects.toThrow(/timed out/);

    // Generous ceiling — the point is "does not wait for `sleep 30`", not a
    // precise deadline that would flake on a loaded CI runner.
    expect(Date.now() - started).toBeLessThan(5000);
  });

  describe('redactValues', () => {
    it('masks known literal secret values that have no recognisable shape', () => {
      const redact = redactValues(['s3cr3t-db-password', 'opaque-api-key-9999']);
      expect(redact('DATABASE_URL=postgres://u:s3cr3t-db-password@h/db')).toBe(
        'DATABASE_URL=postgres://u:***@h/db',
      );
      expect(redact('KEY=opaque-api-key-9999')).toBe('KEY=***');
    });

    it('still applies the shape-based rules', () => {
      expect(redactValues(['unused-value-here'])('token ghp_abc123DEF')).toBe('token ghp_***');
    });

    it('ignores short values so ordinary build output is not corrupted', () => {
      // Masking a 3-char value would shred every log line containing it.
      const redact = redactValues(['dev', 'ok']);
      expect(redact('building in dev mode: ok')).toBe('building in dev mode: ok');
    });

    it('masks the longest value first so overlapping secrets do not leak a suffix', () => {
      const redact = redactValues(['abcdefgh', 'abcdefghijkl']);
      expect(redact('v=abcdefghijkl')).toBe('v=***');
    });
  });
});

/**
 * `cleanEnv` — keeping the panel's own secrets out of anything that runs
 * repository content.
 *
 * The panel's systemd unit puts ENCRYPTION_KEY and SESSION_SECRET in its
 * process environment, and the local executor spread `process.env` into every
 * child. So `npm install` and `npm run build` for EVERY project received the key
 * that decrypts every SSH key and GitHub token in the database. No privilege
 * escalation required — a malicious dependency just reads process.env.
 */
describe('cleanEnv', () => {
  const KEY = 'ENCRYPTION_KEY';
  const SENTINEL = 'sentinel-value-do-not-leak';

  beforeEach(() => {
    process.env[KEY] = SENTINEL;
  });
  afterEach(() => {
    delete process.env[KEY];
  });

  it('inherits the panel environment by default (panel-authored commands)', async () => {
    // Unchanged behaviour for systemctl/git/curl, which the panel writes itself.
    const out = await new LocalExecutor().execShell(`printf '%s' "$${KEY}"`, { env: { X: '1' } });
    expect(out.stdout).toBe(SENTINEL);
  });

  it('withholds the panel environment when cleanEnv is set', async () => {
    const out = await new LocalExecutor().execShell(`printf '[%s]' "$${KEY}"`, {
      env: { X: '1' },
      cleanEnv: true,
    });
    expect(out.stdout).toBe('[]');
  });

  it('still passes PATH and the explicitly requested variables', async () => {
    // A build with no PATH cannot find node; the point is to drop secrets, not
    // to make the environment unusable.
    const out = await new LocalExecutor().execShell(
      `printf '%s:%s' "$MY_VAR" "$(command -v sh >/dev/null && echo path-ok)"`,
      { env: { MY_VAR: 'passed' }, cleanEnv: true },
    );
    expect(out.stdout).toBe('passed:path-ok');
  });

  it('drops PORT too — a build script could misread the panel port as its own', async () => {
    process.env.PORT = '9000';
    const out = await new LocalExecutor().execShell(`printf '[%s]' "$PORT"`, {
      env: {},
      cleanEnv: true,
    });
    expect(out.stdout).toBe('[]');
    delete process.env.PORT;
  });
});
