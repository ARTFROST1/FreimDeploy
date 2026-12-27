import { describe, expect, it } from 'vitest';
import { partnerSchema } from '../schemas';

const partner = { id: 'safe', name: 'Safe', logo: '' };

describe('partnerSchema href', () => {
  it('accepts empty and HTTP(S) destinations', () => {
    expect(partnerSchema.safeParse({ ...partner, href: '' }).success).toBe(true);
    expect(partnerSchema.safeParse({ ...partner, href: 'https://example.com' }).success).toBe(true);
  });

  it('rejects executable and protocol-relative destinations', () => {
    expect(partnerSchema.safeParse({ ...partner, href: 'javascript:alert(1)' }).success).toBe(false);
    expect(partnerSchema.safeParse({ ...partner, href: '//evil.example' }).success).toBe(false);
  });
});
