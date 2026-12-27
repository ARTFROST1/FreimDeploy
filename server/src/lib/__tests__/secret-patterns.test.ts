import { describe, it, expect } from 'vitest';
import { redactSecretsInText } from '../secret-patterns';

describe('redactSecretsInText', () => {
  it('strips git credential-helper tokens embedded in clone URLs', () => {
    expect(redactSecretsInText('https://x-access-token:ghp_secretvalue@github.com/a/b')).toBe(
      'https://x-access-token:***@github.com/a/b',
    );
    expect(redactSecretsInText('https://oauth2:glpat-abcdefghij0123456789@gitlab.com/a/b')).toBe(
      'https://oauth2:***@gitlab.com/a/b',
    );
  });

  it('strips protocol://user:pass@host credentials for common schemes', () => {
    expect(
      redactSecretsInText('DATABASE_URL=postgres://appuser:s3cr3t-pass@db.internal:5432/app'),
    ).toBe('DATABASE_URL=postgres://appuser:***@db.internal:5432/app');
    expect(redactSecretsInText('cloning ssh://git:hunter2@host.example/repo.git')).toBe(
      'cloning ssh://git:***@host.example/repo.git',
    );
  });

  it('strips full GitHub tokens (unlike the prefix-only spawn.ts rule)', () => {
    const out = redactSecretsInText('token ghp_1234567890ABCDEFghijklmnop');
    expect(out).toBe('token gh_***');
    expect(out).not.toContain('1234567890');
  });

  it('strips GitLab personal access tokens', () => {
    const out = redactSecretsInText('Authorization: glpat-ABCDEFGHIJ0123456789');
    expect(out).toBe('Authorization: glpat-***');
  });

  it('strips AWS access key ids (both AKIA and ASIA) and adjacent secret keys', () => {
    expect(redactSecretsInText('key AKIAIOSFODNN7EXAMPLE here')).toBe('key AKIA*** here');
    expect(redactSecretsInText('key ASIAIOSFODNN7EXAMPLE here')).toBe('key AKIA*** here');
    expect(
      redactSecretsInText('aws_secret_access_key=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'),
    ).toBe('aws_secret_access_key=***');
  });

  it('strips Bearer and JWT-shaped tokens', () => {
    expect(redactSecretsInText('Authorization: Bearer eyJhbGciOi.payload.sig')).toBe(
      'Authorization: Bearer ***',
    );
    expect(redactSecretsInText('curl -H "Bearer opaque-long-lived-token-value"')).toBe(
      'curl -H "Bearer ***"',
    );
  });

  it('collapses PEM private-key blocks', () => {
    const pem =
      'before\n-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\nmoresecretbytes\n-----END RSA PRIVATE KEY-----\nafter';
    const out = redactSecretsInText(pem);
    expect(out).not.toContain('moresecretbytes');
    expect(out).toContain('before');
    expect(out).toContain('after');
  });

  it('strips generic api_key= / secret_key= assignments', () => {
    expect(redactSecretsInText('api_key=sk_live_51H9abcdefghijklmno')).toBe('api_key=***');
    expect(redactSecretsInText('SECRET_KEY: "abcdefghij0123456789"')).toBe('SECRET_KEY: ***');
  });

  it('leaves ordinary build output untouched', () => {
    const line = 'npm warn deprecated inflight@1.0.6: This module is not supported';
    expect(redactSecretsInText(line)).toBe(line);
    const line2 = '<== install: 4.2s';
    expect(redactSecretsInText(line2)).toBe(line2);
  });

  // Review finding F2 (task П2, ReDoS): review measured ~34s on the
  // unbounded version of this pattern against a 4MB string. Bounded
  // quantifiers cap the per-position backtrack cost; this asserts the fix
  // actually holds, not just that the function still returns SOMETHING.
  it('does not exhibit quadratic blowup on a long run with no terminating "@" (ReDoS PoC)', () => {
    // Exact reproduction from the review finding (~1MB; review's "4MB ≈
    // 34s" figure was measured on a larger multiple of the same shape).
    const evil = ('x-access-token:' + 'a'.repeat(500)).repeat(2000);
    const started = performance.now();
    redactSecretsInText(evil);
    const elapsedMs = performance.now() - started;
    expect(elapsedMs).toBeLessThan(200);
  });

  // Isolates the quantifier fix FROM the input-length cap: this string is
  // entirely under MAX_INPUT_LEN (64KB), so nothing gets truncated away —
  // if the quantifiers themselves were still unbounded, this alone would be
  // slow regardless of the cap above.
  it('stays fast on an adversarial string entirely under the 64KB input cap', () => {
    const evil = ('x-access-token:' + 'a'.repeat(500)).repeat(120); // ~62KB, still < 64KB
    const started = performance.now();
    redactSecretsInText(evil);
    const elapsedMs = performance.now() - started;
    expect(elapsedMs).toBeLessThan(200);
  });

  // The 64KB input cap (task П2, F2) is a SEPARATE layer from the bounded
  // quantifiers above — belt and suspenders, not redundant: it also bounds
  // memory/log-row size for any pattern this module might grow later.
  describe('input length cap', () => {
    it('redacts only the first 64KB and appends a truncation marker, dropping the rest', () => {
      const secret = 'ghp_' + 'B'.repeat(40);
      const filler = 'x'.repeat(70 * 1024); // well past MAX_INPUT_LEN (64 * 1024)
      // Secret placed PAST the cutoff — must never appear in the output.
      const input = filler + secret;

      const out = redactSecretsInText(input);

      expect(out).toContain('…[truncated]');
      expect(out).not.toContain(secret);
      expect(out.length).toBeLessThan(input.length);
    });

    it('still redacts a secret that sits BEFORE the cutoff', () => {
      const secret = 'ghp_' + 'C'.repeat(40);
      const filler = 'y'.repeat(70 * 1024);
      // Space between the two: without a non-word character right after the
      // secret, the token regex's trailing `\b` can never match — 'y' is a
      // word character too, so the greedy class would just run straight
      // into the filler instead of stopping at the secret's real boundary.
      const input = `${secret} ${filler}`; // secret is within the first 64KB

      const out = redactSecretsInText(input);

      expect(out).toContain('gh_***');
      expect(out).not.toContain(secret);
    });

    it('leaves input at or under the cap untouched by truncation', () => {
      const input = 'a'.repeat(64 * 1024); // exactly MAX_INPUT_LEN
      const out = redactSecretsInText(input);
      expect(out).not.toContain('[truncated]');
      expect(out).toBe(input);
    });
  });

  it('is idempotent: running twice yields the same result as running once', () => {
    const samples = [
      'https://x-access-token:ghp_secretvalue@github.com/a/b',
      'DATABASE_URL=postgres://appuser:s3cr3t-pass@db.internal:5432/app',
      'token ghp_1234567890ABCDEFghijklmnop',
      'Authorization: glpat-ABCDEFGHIJ0123456789',
      'key AKIAIOSFODNN7EXAMPLE here',
      'aws_secret_access_key=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      'Authorization: Bearer eyJhbGciOi.payload.sig',
      '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----',
      'api_key=sk_live_51H9abcdefghijklmno',
      'plain build output, nothing secret here',
    ];
    for (const s of samples) {
      const once = redactSecretsInText(s);
      const twice = redactSecretsInText(once);
      expect(twice).toBe(once);
    }
  });
});
