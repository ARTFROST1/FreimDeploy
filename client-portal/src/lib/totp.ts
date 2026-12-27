import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import { BRAND_NAME } from '@fd/shared/brand';

/**
 * RFC 6238 TOTP (HMAC-SHA1, 30-second step, 6 digits) on `node:crypto` only.
 *
 * WHY A SECOND COPY. The panel has its own `server/src/lib/totp.ts` with the
 * same algorithm. This module is deliberately NOT an import of it: the portal
 * is a separate deployable that gets bundled on its own
 * (build/bundle.mjs → dist/bundle/portal/portal.js) and shares nothing with
 * the panel's source tree today. Reaching into `server/` for one 80-line
 * primitive would couple the two packages' build graphs for no benefit — the
 * algorithm is a frozen standard, and both copies are pinned to the published
 * RFC 6238 test vectors by their own unit tests, so they cannot drift in any
 * way that matters.
 */

const DIGITS = 6;
export const STEP_SECONDS = 30;
/** Accept the previous and next step too — clocks drift (RFC 6238 §6). */
const DEFAULT_WINDOW = 1;

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** RFC 4648 base32, uppercase, no padding (what authenticator apps expect). */
export function base32Encode(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** Inverse of `base32Encode`. Tolerates lowercase, spaces and `=` padding
 * (users retype secrets by hand). Throws on any other character. */
export function base32Decode(input: string): Buffer {
  const cleaned = input.replace(/[\s=]/g, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of cleaned) {
    const idx = BASE32_ALPHABET.indexOf(char);
    if (idx === -1) throw new Error(`Invalid base32 character: ${char}`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** A fresh 20-byte (160-bit, the RFC 6238 SHA-1 recommendation) secret, base32-encoded. */
export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

/** The 8-byte big-endian counter RFC 4226 HMACs. */
function counterBuffer(counter: number): Buffer {
  const buf = Buffer.alloc(8);
  // `writeBigUInt64BE` rather than two 32-bit writes: counters stay well
  // inside Number.MAX_SAFE_INTEGER, but BigInt conversion keeps it exact.
  buf.writeBigUInt64BE(BigInt(Math.floor(counter)));
  return buf;
}

/** HOTP (RFC 4226) value for an explicit counter. */
export function hotp(secretBase32: string, counter: number, digits = DIGITS): string {
  const key = base32Decode(secretBase32);
  const digest = createHmac('sha1', key).update(counterBuffer(counter)).digest();
  // Dynamic truncation, RFC 4226 §5.3.
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary =
    ((digest[offset]! & 0x7f) << 24) |
    (digest[offset + 1]! << 16) |
    (digest[offset + 2]! << 8) |
    digest[offset + 3]!;
  return String(binary % 10 ** digits).padStart(digits, '0');
}

/** The step counter for a unix time in SECONDS. */
export function counterFor(unixSeconds: number): number {
  return Math.floor(unixSeconds / STEP_SECONDS);
}

/** Current 6-digit code. `unixSeconds` is injectable so tests can pin time. */
export function totpCode(
  secretBase32: string,
  unixSeconds: number = Math.floor(Date.now() / 1000),
): string {
  return hotp(secretBase32, counterFor(unixSeconds));
}

/**
 * Constant-time-ish verification across ±`window` steps. The comparison itself
 * is `timingSafeEqual` per candidate; the number of candidates is fixed, so the
 * loop leaks nothing about the code. Returns false (never throws) for a
 * malformed code or an unparseable secret, so a corrupted stored secret can't
 * 500 the login route.
 */
export function verifyTotp(
  secretBase32: string,
  code: string,
  options: { unixSeconds?: number; window?: number } = {},
): boolean {
  return matchingTotpCounter(secretBase32, code, options) !== null;
}

/** Counter matched by a valid code. Persisting it makes an accepted TOTP
 * genuinely one-time even throughout the ±1 clock-skew window. */
export function matchingTotpCounter(
  secretBase32: string,
  code: string,
  options: { unixSeconds?: number; window?: number } = {},
): number | null {
  const unixSeconds = options.unixSeconds ?? Math.floor(Date.now() / 1000);
  const window = options.window ?? DEFAULT_WINDOW;
  const cleaned = code.replace(/\s/g, '');
  if (!/^[0-9]{6}$/.test(cleaned)) return null;

  const expectedBuf = Buffer.from(cleaned, 'utf8');
  const base = counterFor(unixSeconds);
  let matched: number | null = null;
  for (let drift = -window; drift <= window; drift++) {
    let candidate: string;
    try {
      candidate = hotp(secretBase32, base + drift);
    } catch {
      return null;
    }
    const candidateBuf = Buffer.from(candidate, 'utf8');
    // No early `return true`: keep the loop's shape independent of which step
    // matched.
    if (candidateBuf.length === expectedBuf.length && timingSafeEqual(candidateBuf, expectedBuf)) {
      matched = base + drift;
    }
  }
  return matched;
}

/**
 * `otpauth://totp/…` URI an authenticator app scans. `issuer` and `account`
 * are percent-encoded; the label keeps the conventional `Issuer:account`
 * shape.
 */
export function otpauthUri(options: {
  secretBase32: string;
  account: string;
  issuer?: string;
}): string {
  const issuer = options.issuer ?? `${BRAND_NAME} CMS`;
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(options.account)}`;
  const params = new URLSearchParams({
    secret: options.secretBase32,
    issuer,
    algorithm: 'SHA1',
    digits: String(DIGITS),
    period: String(STEP_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}
