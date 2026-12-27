/**
 * Common secret-shaped token patterns, applied independently at TWO points
 * in the deploy pipeline (task П2 — hardening):
 *
 *   - `server/src/lib/executor/spawn.ts`'s `redactSecrets` — the executor's
 *     source-level redaction, applied to every command's stdout/stderr and
 *     every error message before it reaches a log sink;
 *   - `server/src/pipeline/deploy-logs.ts`'s `appendDeployLog` — the deploy
 *     log's OWN last line of defence, because that sink also receives
 *     panel-authored lines (step names, env diffs, error messages built by
 *     pipeline code) that never pass through the executor at all.
 *
 * Both call sites ADD this set on top of their existing patterns rather than
 * replacing them — see the doc comments there for why each one exists.
 *
 * Patterns adapted from coolify (Apache-2.0): `remove_iip()` in
 * `_research/coolify/bootstrap/helpers/remoteProcess.php`. Not a literal
 * port — the email-address and ANSI-stripping rules were dropped (out of
 * scope here: build logs legitimately contain colour codes and addresses),
 * and lengths/prefixes were tightened to the token shapes actually named in
 * the task brief.
 *
 * Review finding F2 (task П2, ReDoS): every quantifier below is BOUNDED
 * (`{min,max}` instead of a bare `*`/`+`), not just cosmetically — an
 * unbounded negated-class quantifier immediately followed by a lookahead or
 * literal that may not appear ANYWHERE in the text (`[^@\s]*(?=@)` when
 * there is no `@` at all) forces the engine to scan to the end of the
 * string and then backtrack one character at a time before giving up, for
 * EVERY position where the pattern's literal prefix matches — O(n) wasted
 * work per prefix occurrence, O(n²) overall for adversarial input (measured
 * by review: ~34s for a 4MB string built from repeated
 * `x-access-token:aaaa…` runs with no `@`). Bounding the quantifier caps
 * the backtrack range instead of letting it scale with input length.
 * `redactSecretsInText` additionally caps the INPUT itself (see
 * `MAX_INPUT_LEN`) as a second, independent layer — a log line past that
 * length carries no useful signal anyway.
 */

/**
 * A log chunk longer than this carries no signal worth reading — and is
 * exactly the shape of input a ReDoS probe would send. Redact only the
 * first slice; the rest is dropped, not merely left unredacted, so a
 * secret sitting past the cutoff cannot leak through unmasked.
 *
 * Counted in JS string units (UTF-16 code units), not encoded bytes — close
 * enough for a defensive cap, and avoids re-encoding every chunk just to
 * measure it.
 */
const MAX_INPUT_LEN = 64 * 1024;

export function redactSecretsInText(text: string): string {
  const input = text.length > MAX_INPUT_LEN ? `${text.slice(0, MAX_INPUT_LEN)}…[truncated]` : text;
  return (
    input
      // Git credential helpers embedded in clone URLs: x-access-token:<pat>@,
      // oauth2:<token>@ (GitLab CI style). Lookahead keeps the '@' in place so
      // re-running this function is a no-op on already-redacted text.
      .replace(/x-access-token:[^@\s]{1,512}(?=@)/g, 'x-access-token:***')
      .replace(/oauth2:[^@\s]{1,512}(?=@)/g, 'oauth2:***')
      // Generic protocol://user:password@host — covers database URLs, ftp,
      // amqp, ssh, git basic auth, etc.
      .replace(
        /((?:https?|postgres|mysql|mongodb|rediss?|mariadb|ftp|sftp|ssh|amqp|amqps|ldap|ldaps|s3):\/\/[^:/\s@]{1,256}:)[^@\s]{1,512}(@)/gi,
        '$1***$2',
      )
      // GitHub tokens (ghp_ personal, gho_ OAuth, ghu_ user-to-server,
      // ghs_ server-to-server, ghr_ refresh) — full token redacted, unlike
      // spawn.ts's shape check which keeps the prefix visible.
      .replace(/\bgh[pousr]_[A-Za-z0-9]{20,255}\b/g, 'gh_***')
      // GitLab personal/CI/runner access tokens
      .replace(/\bglpat-[A-Za-z0-9\-_]{20,255}\b/g, 'glpat-***')
      // AWS access key ids (AKIA = long-term, ASIA = STS temporary) and the
      // secret key that typically sits next to one in env dumps
      .replace(/\bA(?:KIA|SIA)[A-Z0-9]{16}\b/g, 'AKIA***')
      .replace(/(aws_secret_access_key\s*[=:]\s*)['"]?[A-Za-z0-9/+=]{20,255}['"]?/gi, '$1***')
      // Bearer / JWT tokens
      .replace(
        /Bearer\s+[A-Za-z0-9\-_]{1,512}\.[A-Za-z0-9\-_]{1,4096}\.[A-Za-z0-9\-_]{1,512}/gi,
        'Bearer ***',
      )
      .replace(/\bBearer\s+[A-Za-z0-9\-_.]{16,4096}/gi, 'Bearer ***')
      // Private key material — collapse the whole PEM block. `[\s\S]*?` is
      // LAZY (minimal-first), not greedy — it does not have the same
      // backtrack-to-end-of-string cost as the negated-class quantifiers
      // above, and it is anchored by the literal BEGIN/END markers rather
      // than a lookahead that might never resolve.
      .replace(
        /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
        '-----BEGIN PRIVATE KEY----- *** -----END PRIVATE KEY-----',
      )
      // Generic api_key=/apikey=/api_secret=/secret_key= assignments — the
      // catch-all for keys with no recognisable shape of their own
      .replace(
        /((?:api[_-]?key|apikey|api[_-]?secret|secret[_-]?key)\s*[=:]\s*)['"]?[A-Za-z0-9\-_]{16,255}['"]?/gi,
        '$1***',
      )
  );
}
