import { describe, it, expect } from 'vitest';
import { createHmac } from 'node:crypto';
import { verifyWebhookSignature, verifyWebhookToken } from '../webhook-signature.js';

const SECRET = 'a'.repeat(64);
const BODY = JSON.stringify({ ref: 'refs/heads/main', after: 'deadbeef' });

function githubSig(body: string, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(body, 'utf8').digest('hex')}`;
}

function giteaSig(body: string, secret: string): string {
  // Gitea sends the bare hex digest — no `sha256=` prefix.
  return createHmac('sha256', secret).update(body, 'utf8').digest('hex');
}

describe('verifyWebhookSignature', () => {
  it('accepts a valid GitHub-style `sha256=<hex>` signature', () => {
    expect(verifyWebhookSignature(BODY, githubSig(BODY, SECRET), SECRET)).toBe(true);
  });

  it('accepts a valid Gitea-style bare-hex signature (no prefix)', () => {
    expect(verifyWebhookSignature(BODY, giteaSig(BODY, SECRET), SECRET)).toBe(true);
  });

  it('rejects a signature computed with the wrong secret', () => {
    expect(verifyWebhookSignature(BODY, githubSig(BODY, SECRET), 'b'.repeat(64))).toBe(false);
  });

  it('rejects a signature computed over a different body', () => {
    const tampered = BODY.replace('main', 'evil');
    expect(verifyWebhookSignature(tampered, githubSig(BODY, SECRET), SECRET)).toBe(false);
  });

  it('rejects a missing signature header', () => {
    expect(verifyWebhookSignature(BODY, undefined, SECRET)).toBe(false);
  });

  it('rejects an empty signature header', () => {
    expect(verifyWebhookSignature(BODY, '', SECRET)).toBe(false);
  });

  it('rejects a malformed (non-hex) signature without throwing', () => {
    expect(verifyWebhookSignature(BODY, 'sha256=not-hex-at-all', SECRET)).toBe(false);
  });

  it('rejects a signature of the wrong length', () => {
    expect(verifyWebhookSignature(BODY, 'sha256=abcd', SECRET)).toBe(false);
  });
});

describe('verifyWebhookToken (GitLab X-Gitlab-Token — direct compare, not HMAC)', () => {
  it('accepts the exact secret', () => {
    expect(verifyWebhookToken('my-secret-token', 'my-secret-token')).toBe(true);
  });

  it('rejects a different token', () => {
    expect(verifyWebhookToken('wrong-token', 'my-secret-token')).toBe(false);
  });

  it('rejects a missing token header', () => {
    expect(verifyWebhookToken(undefined, 'my-secret-token')).toBe(false);
  });

  it('rejects a token of different length without throwing', () => {
    expect(verifyWebhookToken('short', 'my-secret-token')).toBe(false);
  });
});
