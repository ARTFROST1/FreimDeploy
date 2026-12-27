import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Proof-of-work captcha — self-hosted, no third party.
 *
 * Why not reCAPTCHA/Turnstile/SmartCaptcha: all three require loading a
 * third-party script into the login page, which means relaxing the panel's CSP
 * (`script-src 'self'` today) and making authentication to critical
 * infrastructure depend on an external service being reachable. For a
 * self-hosted deploy platform that trade is not worth it. See
 * docs/SECURITY-HARDENING-PLAN.md Часть I.
 *
 * What this does and does not do — stated plainly so nobody over-trusts it:
 *  - It makes each login attempt cost measurable CPU in the CLIENT, so a
 *    high-rate credential-stuffing run becomes expensive rather than free.
 *  - It is NOT a bot detector. A determined attacker willing to spend CPU still
 *    gets through one attempt at a time. The controls that actually stop a
 *    targeted attack are the persistent per-account lockout and TOTP; this is
 *    the cheap outer layer that keeps volume down.
 *
 * Design: stateless challenges. The server signs `{nonce, difficulty, expiry}`
 * with an HMAC, so nothing needs storing until a solution comes back — only
 * *spent* challenges are remembered, and only until they expire. That keeps the
 * issuing endpoint free of unbounded state (an obvious DoS if we stored every
 * issued challenge).
 */

/** Leading zero BITS required. 18 ≈ 260k hashes ≈ 100-400ms of JS. */
export const DEFAULT_DIFFICULTY = 18;
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const MAX_NONCE_LEN = 32;

export interface Challenge {
  /** Random per-challenge value the client must hash against. */
  challenge: string;
  /** Leading zero bits required in sha256(challenge + solution). */
  difficulty: number;
  /** Epoch ms after which the challenge is refused. */
  expiresAt: number;
  /** HMAC binding the three fields above — makes issuing stateless. */
  sig: string;
}

export type PowVerdict =
  | { ok: true }
  | {
      ok: false;
      reason: 'malformed' | 'bad-signature' | 'expired' | 'already-used' | 'insufficient-work';
    };

function secret(): string {
  // Reuses the panel's session secret material. Falls back to a per-process
  // random value so a misconfigured install still gets *working* captchas
  // rather than a crash loop — the failure mode is "challenges don't survive a
  // restart", which is harmless for a 5-minute TTL.
  return process.env.SESSION_SECRET || process.env.FD_POW_SECRET || PROCESS_FALLBACK;
}
const PROCESS_FALLBACK = randomBytes(32).toString('hex');

function sign(challenge: string, difficulty: number, expiresAt: number): string {
  return createHmac('sha256', secret())
    .update(`${challenge}.${difficulty}.${expiresAt}`)
    .digest('hex');
}

export function issueChallenge(difficulty = DEFAULT_DIFFICULTY): Challenge {
  const challenge = randomBytes(16).toString('hex');
  const expiresAt = Date.now() + CHALLENGE_TTL_MS;
  return { challenge, difficulty, expiresAt, sig: sign(challenge, difficulty, expiresAt) };
}

/** Count leading zero bits of a digest. */
function leadingZeroBits(buf: Buffer): number {
  let bits = 0;
  for (const byte of buf) {
    if (byte === 0) {
      bits += 8;
      continue;
    }
    // Math.clz32 counts within 32 bits; the byte occupies the low 8.
    bits += Math.clz32(byte) - 24;
    break;
  }
  return bits;
}

export function meetsDifficulty(challenge: string, solution: string, difficulty: number): boolean {
  const digest = createHash('sha256').update(`${challenge}${solution}`).digest();
  return leadingZeroBits(digest) >= difficulty;
}

/**
 * Spent-challenge memory. Bounded by the TTL: entries are pruned on every
 * write, so this cannot grow without limit even under a flood.
 */
const spent = new Map<string, number>();

function pruneSpent(now: number): void {
  for (const [key, exp] of spent) {
    if (exp <= now) spent.delete(key);
  }
}

/** Test seam — reset the spent set between cases. */
export function __resetSpentChallenges(): void {
  spent.clear();
}

export function verifySolution(
  input: {
    challenge?: unknown;
    difficulty?: unknown;
    expiresAt?: unknown;
    sig?: unknown;
    solution?: unknown;
  },
  now: number = Date.now(),
): PowVerdict {
  const { challenge, difficulty, expiresAt, sig, solution } = input;

  if (
    typeof challenge !== 'string' ||
    typeof sig !== 'string' ||
    typeof solution !== 'string' ||
    typeof difficulty !== 'number' ||
    typeof expiresAt !== 'number' ||
    !/^[0-9a-f]{32}$/.test(challenge) ||
    !Number.isInteger(difficulty) ||
    difficulty < 1 ||
    difficulty > 32 ||
    !Number.isFinite(expiresAt) ||
    solution.length === 0 ||
    solution.length > MAX_NONCE_LEN
  ) {
    return { ok: false, reason: 'malformed' };
  }

  // Signature first: refuse to do any work (or touch the spent map) for a
  // challenge we did not issue, so an attacker cannot fill it with junk keys.
  const expected = Buffer.from(sign(challenge, difficulty, expiresAt), 'utf8');
  const actual = Buffer.from(sig, 'utf8');
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return { ok: false, reason: 'bad-signature' };
  }

  if (expiresAt <= now) return { ok: false, reason: 'expired' };

  pruneSpent(now);
  if (spent.has(challenge)) return { ok: false, reason: 'already-used' };

  if (!meetsDifficulty(challenge, solution, difficulty)) {
    return { ok: false, reason: 'insufficient-work' };
  }

  // One-time: burn it only once the work checks out, so a wrong guess doesn't
  // consume the user's challenge and force a pointless re-solve.
  spent.set(challenge, expiresAt);
  return { ok: true };
}

/**
 * Reference solver — used by tests and by the CLI/e2e helpers. The browser has
 * its own copy in the UI so it can report progress; keep the hash input format
 * (`challenge + solution`) identical in both.
 */
export function solveChallenge(
  challenge: string,
  difficulty: number,
  maxIterations = 50_000_000,
): string {
  for (let i = 0; i < maxIterations; i++) {
    const candidate = i.toString(36);
    if (meetsDifficulty(challenge, candidate, difficulty)) return candidate;
  }
  throw new Error('PoW solver exhausted iterations');
}
