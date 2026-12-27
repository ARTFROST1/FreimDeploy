import { describe, it, expect } from 'vitest';
import {
  base32Decode,
  base32Encode,
  counterFor,
  generateTotpSecret,
  hotp,
  otpauthUri,
  totpCode,
  verifyTotp,
  STEP_SECONDS,
} from '../totp.js';

/**
 * RFC 6238's published test vectors are the whole point of this file: the portal
 * has its own TOTP implementation (see the WHY A SECOND COPY note in totp.ts),
 * and the only thing that guarantees it cannot drift from the panel's copy — or
 * from every authenticator app on the planet — is that both are pinned to the
 * standard's numbers rather than to each other.
 *
 * The RFC's SHA-1 secret is the ASCII string "12345678901234567890"; its table
 * lists 8-digit codes, and a 6-digit code is the same value modulo 10^6, i.e.
 * the last six digits.
 */
const RFC_SECRET_ASCII = '12345678901234567890';
const RFC_SECRET_BASE32 = base32Encode(Buffer.from(RFC_SECRET_ASCII, 'ascii'));

const RFC_6238_SHA1_VECTORS: Array<{ unixSeconds: number; eightDigits: string }> = [
  { unixSeconds: 59, eightDigits: '94287082' },
  { unixSeconds: 1111111109, eightDigits: '07081804' },
  { unixSeconds: 1111111111, eightDigits: '14050471' },
  { unixSeconds: 1234567890, eightDigits: '89005924' },
  { unixSeconds: 2000000000, eightDigits: '69279037' },
  { unixSeconds: 20000000000, eightDigits: '65353130' },
];

describe('base32', () => {
  it('matches the RFC 4648 encoding of the RFC 6238 secret', () => {
    expect(RFC_SECRET_BASE32).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  });

  it('round-trips arbitrary bytes', () => {
    for (const length of [1, 2, 3, 4, 5, 10, 20, 32]) {
      const bytes = Buffer.from(Array.from({ length }, (_, i) => (i * 37 + 11) & 0xff));
      expect(base32Decode(base32Encode(bytes)).equals(bytes)).toBe(true);
    }
  });

  it('tolerates the lowercase / spaced / padded forms a user types by hand', () => {
    const canonical = base32Decode(RFC_SECRET_BASE32);
    expect(base32Decode(RFC_SECRET_BASE32.toLowerCase()).equals(canonical)).toBe(true);
    expect(base32Decode('GEZD GNBV GY3T QOJQ GEZD GNBV GY3T QOJQ').equals(canonical)).toBe(true);
    expect(base32Decode(`${RFC_SECRET_BASE32}====`).equals(canonical)).toBe(true);
  });

  it('throws on a character outside the alphabet', () => {
    expect(() => base32Decode('GEZD1NBV')).toThrow(/Invalid base32/);
  });
});

describe('RFC 6238 test vectors (HMAC-SHA1, 30s step, 6 digits)', () => {
  for (const { unixSeconds, eightDigits } of RFC_6238_SHA1_VECTORS) {
    const expected = eightDigits.slice(-6);
    it(`T=${unixSeconds} → ${expected}`, () => {
      expect(totpCode(RFC_SECRET_BASE32, unixSeconds)).toBe(expected);
      // Same value reached through the HOTP primitive and the step counter.
      expect(hotp(RFC_SECRET_BASE32, counterFor(unixSeconds))).toBe(expected);
    });
  }

  it('counterFor uses a 30-second step', () => {
    expect(counterFor(0)).toBe(0);
    expect(counterFor(29)).toBe(0);
    expect(counterFor(30)).toBe(1);
    expect(counterFor(59)).toBe(1);
    expect(STEP_SECONDS).toBe(30);
  });
});

describe('verifyTotp', () => {
  const NOW = 1111111111;

  it('accepts the current code', () => {
    expect(
      verifyTotp(RFC_SECRET_BASE32, totpCode(RFC_SECRET_BASE32, NOW), { unixSeconds: NOW }),
    ).toBe(true);
  });

  it('accepts the previous and next step (±1 window for clock drift)', () => {
    const previous = totpCode(RFC_SECRET_BASE32, NOW - STEP_SECONDS);
    const next = totpCode(RFC_SECRET_BASE32, NOW + STEP_SECONDS);
    expect(verifyTotp(RFC_SECRET_BASE32, previous, { unixSeconds: NOW })).toBe(true);
    expect(verifyTotp(RFC_SECRET_BASE32, next, { unixSeconds: NOW })).toBe(true);
  });

  it('rejects two steps away', () => {
    const stale = totpCode(RFC_SECRET_BASE32, NOW - 2 * STEP_SECONDS);
    expect(verifyTotp(RFC_SECRET_BASE32, stale, { unixSeconds: NOW })).toBe(false);
  });

  it('ignores whitespace in the typed code', () => {
    const code = totpCode(RFC_SECRET_BASE32, NOW);
    expect(
      verifyTotp(RFC_SECRET_BASE32, `${code.slice(0, 3)} ${code.slice(3)}`, { unixSeconds: NOW }),
    ).toBe(true);
  });

  it('returns false (never throws) for a malformed code or an unreadable secret', () => {
    expect(verifyTotp(RFC_SECRET_BASE32, '', { unixSeconds: NOW })).toBe(false);
    expect(verifyTotp(RFC_SECRET_BASE32, 'abcdef', { unixSeconds: NOW })).toBe(false);
    expect(verifyTotp(RFC_SECRET_BASE32, '1234567', { unixSeconds: NOW })).toBe(false);
    // A corrupted stored secret must not be able to 500 the login route.
    expect(verifyTotp('not-base32-!!!', '123456', { unixSeconds: NOW })).toBe(false);
  });
});

describe('generateTotpSecret / otpauthUri', () => {
  it('generates a 160-bit secret (RFC 6238 §5.1) in base32', () => {
    const secret = generateTotpSecret();
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(base32Decode(secret)).toHaveLength(20);
    expect(generateTotpSecret()).not.toBe(secret);
  });

  it('builds a scannable otpauth URI with the parameters this implementation actually uses', () => {
    const uri = otpauthUri({ secretBase32: RFC_SECRET_BASE32, account: 'client@example.com' });
    expect(uri.startsWith('otpauth://totp/')).toBe(true);
    expect(uri).toContain(`secret=${RFC_SECRET_BASE32}`);
    expect(uri).toContain('algorithm=SHA1');
    expect(uri).toContain('digits=6');
    expect(uri).toContain('period=30');
    // The label is percent-encoded, so an email's `@` cannot break the URI.
    expect(uri).toContain('client%40example.com');
  });
});
