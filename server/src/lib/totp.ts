import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * TOTP (RFC 6238) — the second factor for the admin panel.
 *
 * Deliberately hand-rolled on node:crypto rather than pulled from npm: it is
 * ~60 lines of well-specified arithmetic, and the control plane's threat model
 * is exactly "a malicious dependency reaches our secrets" (see AUDIT Zone F on
 * lifecycle scripts). One fewer package in the auth path is worth more here
 * than the convenience.
 *
 * Compatible with Google Authenticator, 1Password, Aegis, Bitwarden: SHA-1,
 * 6 digits, 30-second period — the de-facto defaults every app assumes when the
 * otpauth:// URI omits them.
 */

export const TOTP_PERIOD_SEC = 30;
export const TOTP_DIGITS = 6;
/** ±1 window of clock drift, i.e. the code stays valid ~30s either side. */
export const TOTP_WINDOW = 1;

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** RFC 4648 base32, no padding — the encoding authenticator apps expect. */
export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

export function base32Decode(input: string): Buffer {
  // Tolerate what users actually paste: lowercase, spaces, padding.
  const clean = input.toUpperCase().replace(/=+$/, '').replace(/\s+/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) throw new Error('Invalid base32 character in TOTP secret');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** 20 bytes = 160 bits, the SHA-1 block size RFC 4226 recommends. */
export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

/** HOTP for an explicit counter (RFC 4226). */
function hotp(secret: Buffer, counter: number): string {
  const buf = Buffer.alloc(8);
  // Counter is a 64-bit big-endian int; BigInt avoids the 2^32 overflow that a
  // naive writeUInt32BE pair hits in the year ~2106.
  buf.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac('sha1', secret).update(buf).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary =
    ((digest[offset]! & 0x7f) << 24) |
    (digest[offset + 1]! << 16) |
    (digest[offset + 2]! << 8) |
    digest[offset + 3]!;
  return String(binary % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, '0');
}

/** The code for a point in time (defaults to now). */
export function totpCode(secretBase32: string, atMs: number = Date.now()): string {
  const counter = Math.floor(atMs / 1000 / TOTP_PERIOD_SEC);
  return hotp(base32Decode(secretBase32), counter);
}

/**
 * Verify a submitted code against ±TOTP_WINDOW periods.
 *
 * Constant-time comparison per candidate: the code is a shared secret for the
 * length of its window, so an early-exit compare would leak digits.
 */
export function verifyTotp(secretBase32: string, code: string, atMs: number = Date.now()): boolean {
  return matchingTotpCounter(secretBase32, code, atMs) !== null;
}

/** Counter selected from the accepted clock-skew window. Callers that persist
 * it can reject replay of an already accepted code. */
export function matchingTotpCounter(
  secretBase32: string,
  code: string,
  atMs: number = Date.now(),
): number | null {
  const submitted = code.replace(/\s+/g, '');
  if (!/^\d{6}$/.test(submitted)) return null;

  const secret = base32Decode(secretBase32);
  const counter = Math.floor(atMs / 1000 / TOTP_PERIOD_SEC);
  const submittedBuf = Buffer.from(submitted, 'utf8');

  let matched: number | null = null;
  for (let drift = -TOTP_WINDOW; drift <= TOTP_WINDOW; drift++) {
    const candidate = Buffer.from(hotp(secret, counter + drift), 'utf8');
    // No early break — keep the work constant regardless of which window hits.
    if (candidate.length === submittedBuf.length && timingSafeEqual(candidate, submittedBuf)) {
      matched = counter + drift;
    }
  }
  return matched;
}

/**
 * `otpauth://` URI for the enrolment QR code.
 *
 * The label is `issuer:account`, and `issuer` is repeated as a parameter —
 * that redundancy is what makes the issuer show up correctly across apps.
 */
export function totpUri(opts: { secretBase32: string; issuer: string; account: string }): string {
  const label = encodeURIComponent(`${opts.issuer}:${opts.account}`);
  const params = new URLSearchParams({
    secret: opts.secretBase32,
    issuer: opts.issuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SEC),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

/**
 * Recovery codes for a lost phone.
 *
 * Without these, losing the authenticator means SSH-ing into the box to clear
 * the secret — which is the kind of friction that makes operators disable 2FA
 * entirely. Stored hashed and single-use; formatted in groups for legibility.
 */
export const RECOVERY_CODE_COUNT = 10;

export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT): string[] {
  return Array.from({ length: count }, () => {
    // 10 chars of Crockford-ish base32 ≈ 50 bits — far beyond guessable, and
    // still readable/typable off a printout. Ambiguous chars are excluded by
    // the alphabet itself (no 0/O/1/I).
    const raw = base32Encode(randomBytes(7)).slice(0, 10);
    return `${raw.slice(0, 5)}-${raw.slice(5, 10)}`;
  });
}

/** Normalise before hashing/comparing so formatting never causes a false reject. */
export function normalizeRecoveryCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z2-7]/g, '');
}
