import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Proof-of-work captcha for the login form.
 *
 * WHY OUR OWN. Decided in docs/SECURITY-HARDENING-PLAN.md (Часть I): a
 * third-party captcha would mean a foreign script in the login page (breaking
 * `script-src 'self'`), a dependency on an external service being reachable,
 * and an account/keys to manage — while solver farms defeat it for ~$1/1000
 * anyway. The strength against brute force comes from the combination of
 * PoW + per-account lockout + TOTP; PoW's only job is to make each individual
 * attempt cost real CPU on the client side.
 *
 * SHAPE. The server issues `{ challenge, difficulty, expiresAt, sig }` where
 * `sig` is an HMAC over the other three with a server-side secret — so no
 * server-side storage is needed to remember an OUTSTANDING challenge (the
 * signature is the storage). The client must find a `nonce` such that
 * `sha256(challenge + nonce)` starts with `difficulty` zero BITS. On
 * verification the server re-checks the signature, the expiry, the leading-zero
 * count, and that this challenge has not already been spent — the one thing
 * that DOES need state, kept as a small in-memory set of consumed challenges
 * (see `consumed` below).
 */

export interface PowChallenge {
  challenge: string;
  difficulty: number;
  /** Unix ms. */
  expiresAt: number;
  sig: string;
}

export interface PowSolution extends PowChallenge {
  nonce: string;
}

export const DEFAULT_DIFFICULTY = 18;
/** Long enough for a slow phone to grind ~2^18 hashes, short enough that a
 * stockpile of pre-solved challenges is worthless. */
export const DEFAULT_TTL_MS = 5 * 60_000;
/** Hard floor in production, so a stray env var cannot switch the captcha off. */
const PRODUCTION_MIN_DIFFICULTY = 18;

/**
 * Difficulty in bits. Tunable via `PORTAL_POW_DIFFICULTY` because the tests
 * (and a slow local machine) have no business grinding the production value on
 * every login — but clamped up to `PRODUCTION_MIN_DIFFICULTY` whenever
 * NODE_ENV is production, so the knob can only ever make DEV cheaper.
 */
export function configuredDifficulty(): number {
  const raw = Number(process.env.PORTAL_POW_DIFFICULTY);
  const requested = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_DIFFICULTY;
  if (process.env.NODE_ENV === 'production') return Math.max(requested, PRODUCTION_MIN_DIFFICULTY);
  return Math.min(requested, 32);
}

function signature(secret: string, challenge: string, difficulty: number, expiresAt: number) {
  return createHmac('sha256', secret)
    .update(`${challenge}.${difficulty}.${expiresAt}`)
    .digest('base64url');
}

export function issueChallenge(
  secret: string,
  options: { difficulty?: number; ttlMs?: number; now?: number } = {},
): PowChallenge {
  const difficulty = options.difficulty ?? configuredDifficulty();
  const now = options.now ?? Date.now();
  const expiresAt = now + (options.ttlMs ?? DEFAULT_TTL_MS);
  const challenge = randomBytes(16).toString('hex');
  return {
    challenge,
    difficulty,
    expiresAt,
    sig: signature(secret, challenge, difficulty, expiresAt),
  };
}

/** Number of leading zero BITS in `digest`. */
export function leadingZeroBits(digest: Buffer): number {
  let bits = 0;
  for (const byte of digest) {
    if (byte === 0) {
      bits += 8;
      continue;
    }
    bits += Math.clz32(byte) - 24; // clz32 of a byte counts the 24 padding bits too
    break;
  }
  return bits;
}

export function hashesTo(challenge: string, nonce: string): Buffer {
  return createHash('sha256').update(`${challenge}${nonce}`).digest();
}

/**
 * Consumed challenges, so a single solved challenge cannot be replayed to
 * make an unlimited number of login attempts free. Value is the challenge's
 * own `expiresAt`, which is also when the entry can be dropped — a challenge
 * past its expiry is rejected by the expiry check anyway, so the set never has
 * to grow beyond one TTL's worth of successful verifications.
 *
 * In-memory (per process) on purpose: the portal is a single process, and the
 * failure mode of losing this map on restart is "one already-solved challenge
 * could be reused once", which is bounded by the same TTL.
 */
const consumed = new Map<string, number>();

function pruneConsumed(now: number): void {
  for (const [challenge, expiresAt] of consumed) {
    if (now > expiresAt) consumed.delete(challenge);
  }
}

/** For tests: forget every consumed challenge. */
export function clearConsumedChallenges(): void {
  consumed.clear();
}

export type PowVerdict =
  | { ok: true }
  | { ok: false; reason: 'malformed' | 'bad-signature' | 'expired' | 'replayed' | 'unsolved' };

/**
 * Full verification. Order matters: everything cheap and stateless first, and
 * the challenge is only marked consumed once it has actually been solved — so
 * a wrong nonce doesn't burn a legitimate user's challenge.
 */
export function verifySolution(
  secret: string,
  solution: Partial<PowSolution> | undefined,
  now: number = Date.now(),
): PowVerdict {
  if (
    !solution ||
    typeof solution.challenge !== 'string' ||
    typeof solution.sig !== 'string' ||
    typeof solution.nonce !== 'string' ||
    typeof solution.difficulty !== 'number' ||
    typeof solution.expiresAt !== 'number' ||
    !Number.isFinite(solution.difficulty) ||
    !Number.isFinite(solution.expiresAt) ||
    solution.nonce.length > 64 ||
    !/^[0-9a-f]{32}$/.test(solution.challenge)
  ) {
    return { ok: false, reason: 'malformed' };
  }

  const expected = signature(secret, solution.challenge, solution.difficulty, solution.expiresAt);
  const got = Buffer.from(solution.sig, 'utf8');
  const want = Buffer.from(expected, 'utf8');
  if (got.length !== want.length || !timingSafeEqual(got, want)) {
    return { ok: false, reason: 'bad-signature' };
  }

  pruneConsumed(now);
  if (now > solution.expiresAt) return { ok: false, reason: 'expired' };
  if (consumed.has(solution.challenge)) return { ok: false, reason: 'replayed' };

  if (leadingZeroBits(hashesTo(solution.challenge, solution.nonce)) < solution.difficulty) {
    return { ok: false, reason: 'unsolved' };
  }

  consumed.set(solution.challenge, solution.expiresAt);
  return { ok: true };
}

/**
 * Reference solver. The browser has its own copy in the SPA
 * (frontend/src/pow.ts) — this one exists for tests and for anyone driving the
 * API from a script.
 */
export function solveChallenge(
  challenge: string,
  difficulty: number,
  maxIterations = 1 << 26,
): string {
  for (let i = 0; i < maxIterations; i++) {
    const nonce = i.toString(36);
    if (leadingZeroBits(hashesTo(challenge, nonce)) >= difficulty) return nonce;
  }
  throw new Error(`No nonce found for difficulty ${difficulty} within ${maxIterations} iterations`);
}
