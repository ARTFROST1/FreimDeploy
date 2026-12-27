import { describe, it, expect } from 'vitest';
import {
  base32Decode,
  base32Encode,
  generateRecoveryCodes,
  generateTotpSecret,
  normalizeRecoveryCode,
  totpCode,
  totpUri,
  verifyTotp,
  TOTP_PERIOD_SEC,
} from '../totp';

describe('base32', () => {
  it('round-trips arbitrary bytes', () => {
    const buf = Buffer.from([0x00, 0x01, 0x7f, 0x80, 0xff, 0xab, 0xcd]);
    expect(base32Decode(base32Encode(buf))).toEqual(buf);
  });

  it('matches RFC 4648 test vectors', () => {
    expect(base32Encode(Buffer.from('f'))).toBe('MY');
    expect(base32Encode(Buffer.from('fo'))).toBe('MZXQ');
    expect(base32Encode(Buffer.from('foo'))).toBe('MZXW6');
    expect(base32Encode(Buffer.from('foobar'))).toBe('MZXW6YTBOI');
  });

  it('tolerates lowercase, whitespace and padding when decoding', () => {
    // Users paste secrets out of password managers in every possible shape.
    expect(base32Decode('mzxw 6ytb oi===')).toEqual(Buffer.from('foobar'));
  });

  it('rejects characters outside the alphabet', () => {
    expect(() => base32Decode('MZXW6YTB0I')).toThrow(/Invalid base32/);
  });
});

describe('totpCode — RFC 6238 test vectors', () => {
  // RFC 6238 Appendix B uses the ASCII secret "12345678901234567890" with SHA-1.
  const secret = base32Encode(Buffer.from('12345678901234567890'));

  const vectors: Array<[number, string]> = [
    [59, '287082'],
    [1111111109, '081804'],
    [1111111111, '050471'],
    [1234567890, '005924'],
    [2000000000, '279037'],
    [20000000000, '353130'],
  ];

  for (const [unixSec, expected] of vectors) {
    it(`T=${unixSec} → ${expected}`, () => {
      expect(totpCode(secret, unixSec * 1000)).toBe(expected);
    });
  }
});

describe('verifyTotp', () => {
  const secret = generateTotpSecret();
  const now = 1_700_000_000_000;

  it('accepts the current code', () => {
    expect(verifyTotp(secret, totpCode(secret, now), now)).toBe(true);
  });

  it('accepts ±1 window of clock drift', () => {
    const prev = totpCode(secret, now - TOTP_PERIOD_SEC * 1000);
    const next = totpCode(secret, now + TOTP_PERIOD_SEC * 1000);
    expect(verifyTotp(secret, prev, now)).toBe(true);
    expect(verifyTotp(secret, next, now)).toBe(true);
  });

  it('rejects codes beyond the drift window', () => {
    const stale = totpCode(secret, now - 3 * TOTP_PERIOD_SEC * 1000);
    expect(verifyTotp(secret, stale, now)).toBe(false);
  });

  it('rejects a wrong code', () => {
    expect(verifyTotp(secret, '000000', now)).toBe(
      totpCode(secret, now) === '000000', // astronomically unlikely, but exact
    );
  });

  it('rejects malformed input without throwing', () => {
    for (const bad of ['', '12345', '1234567', 'abcdef', '12 34 56 78']) {
      expect(verifyTotp(secret, bad, now)).toBe(false);
    }
  });

  it('tolerates a space-separated code as typed by a human', () => {
    const code = totpCode(secret, now);
    expect(verifyTotp(secret, `${code.slice(0, 3)} ${code.slice(3)}`, now)).toBe(true);
  });

  it('a different secret does not validate', () => {
    const other = generateTotpSecret();
    expect(verifyTotp(other, totpCode(secret, now), now)).toBe(false);
  });
});

describe('totpUri', () => {
  it('builds a URI authenticator apps can parse', () => {
    const uri = totpUri({
      secretBase32: 'JBSWY3DPEHPK3PXP',
      issuer: 'FrostDeploy',
      account: 'admin',
    });
    expect(uri.startsWith('otpauth://totp/FrostDeploy%3Aadmin?')).toBe(true);
    const params = new URL(uri.replace('otpauth://', 'https://')).searchParams;
    expect(params.get('secret')).toBe('JBSWY3DPEHPK3PXP');
    expect(params.get('issuer')).toBe('FrostDeploy');
    expect(params.get('digits')).toBe('6');
    expect(params.get('period')).toBe('30');
  });
});

describe('recovery codes', () => {
  it('generates 10 distinct formatted codes', () => {
    const codes = generateRecoveryCodes();
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const c of codes) expect(c).toMatch(/^[A-Z2-7]{5}-[A-Z2-7]{5}$/);
  });

  it('normalises formatting so a hyphen or case never causes a false reject', () => {
    expect(normalizeRecoveryCode('abcde-fghij')).toBe('ABCDEFGHIJ');
    expect(normalizeRecoveryCode(' ABCDE FGHIJ ')).toBe('ABCDEFGHIJ');
  });

  it('secrets are unique per call', () => {
    expect(generateTotpSecret()).not.toBe(generateTotpSecret());
  });
});
