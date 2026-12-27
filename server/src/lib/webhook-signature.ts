import { createHmac, timingSafeEqual } from 'node:crypto';

const HEX64 = /^[0-9a-f]{64}$/i;

/**
 * Timing-safe HMAC-SHA256 verification for git-hosting push webhooks.
 * Handles both header shapes providers use for the SAME algorithm: GitHub's
 * `X-Hub-Signature-256` (`sha256=<hex>`) and Gitea's `X-Gitea-Signature`
 * (bare hex digest, no prefix) — one function covers both (task П1 spec).
 *
 * Approach adapted BY MEANING, not copied, from
 * `_research/frost/apps/app/src/lib/webhook.ts:17-25` (frost carries no
 * LICENSE file, so only the technique — HMAC over the raw body, compare
 * lengths before `timingSafeEqual` — is reused): compute the expected
 * digest, decode both sides as fixed-length byte buffers, and let
 * `timingSafeEqual` do the actual comparison so response timing can't leak
 * how many leading bytes matched.
 */
export function verifyWebhookSignature(
  rawBody: string,
  signatureHeader: string | undefined,
  secret: string,
): boolean {
  if (!signatureHeader) return false;

  const provided = signatureHeader.startsWith('sha256=')
    ? signatureHeader.slice('sha256='.length)
    : signatureHeader;

  // Reject non-hex/wrong-length input before touching timingSafeEqual — that
  // function throws (not returns false) on a length mismatch, and Buffer.from
  // with a non-hex string silently truncates instead of erroring, so both
  // failure modes have to be caught here rather than relying on the compare.
  if (!HEX64.test(provided)) return false;

  const expected = createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
  return timingSafeEqual(Buffer.from(provided, 'hex'), Buffer.from(expected, 'hex'));
}

/**
 * Direct timing-safe comparison for GitLab's `X-Gitlab-Token` header — GitLab
 * sends the shared secret itself, not an HMAC digest, so there is nothing to
 * hash: the header IS the secret and must match it exactly.
 */
export function verifyWebhookToken(tokenHeader: string | undefined, secret: string): boolean {
  if (!tokenHeader) return false;
  const a = Buffer.from(tokenHeader, 'utf8');
  const b = Buffer.from(secret, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
