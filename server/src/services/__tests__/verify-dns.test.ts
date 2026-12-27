import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// `dig` ships in dnsutils, which a stock Debian does not have and the installer
// never required, so every check failed with "DNS not configured, current IP: —"
// on domains that resolved perfectly well. Node's own resolver has no such
// dependency — these tests pin that the lookup goes through it.
const publicResolve4 = vi.hoisted(() => vi.fn());
const systemResolve4 = vi.hoisted(() => vi.fn());
const setServers = vi.hoisted(() => vi.fn());
vi.mock('node:dns/promises', () => ({
  resolve4: systemResolve4,
  Resolver: class {
    setServers = setServers;
    resolve4 = publicResolve4;
  },
}));

const { verifyDns } = await import('../proxy-service.js');

describe('verifyDns', () => {
  beforeEach(() => {
    publicResolve4.mockReset();
    systemResolve4.mockReset();
    setServers.mockReset();
  });
  afterEach(() => vi.restoreAllMocks());

  it('verifies a domain pointing at the expected address', async () => {
    publicResolve4.mockResolvedValue(['148.253.209.181']);
    await expect(verifyDns('site.example.com', '148.253.209.181')).resolves.toMatchObject({
      verified: true,
      actualIp: '148.253.209.181',
    });
  });

  it('reports the address it actually found when it differs', async () => {
    publicResolve4.mockResolvedValue(['1.2.3.4']);
    const result = await verifyDns('site.example.com', '148.253.209.181');
    expect(result.verified).toBe(false);
    expect(result.actualIp).toBe('1.2.3.4');
  });

  it('resolves a wildcard-covered subdomain like any other name', async () => {
    publicResolve4.mockResolvedValue(['148.253.209.181']);
    await expect(verifyDns('astro-starter.obrazz-ai.ru', '148.253.209.181')).resolves.toMatchObject(
      { verified: true },
    );
  });

  it('treats an unresolvable name as not configured, without throwing', async () => {
    publicResolve4.mockRejectedValue(
      Object.assign(new Error('queryA ENOTFOUND'), { code: 'ENOTFOUND' }),
    );
    const result = await verifyDns('nope.example.com', '148.253.209.181');
    expect(result.verified).toBe(false);
    expect(result.actualIp).toBeUndefined();
  });

  it('rejects a syntactically invalid domain before looking anything up', async () => {
    await expect(verifyDns('not a domain', '1.2.3.4')).rejects.toThrow(/Invalid domain/);
    expect(publicResolve4).not.toHaveBeenCalled();
  });
});

// A stale entry in the panel host's own cache made the check accuse an owner of
// misconfigured DNS while every authoritative server already returned the right
// address. The check must report what the rest of the internet sees.
describe('verifyDns — resolver choice', () => {
  beforeEach(() => {
    publicResolve4.mockReset();
    systemResolve4.mockReset();
    setServers.mockReset();
  });

  it('asks public resolvers, not the host resolver', async () => {
    publicResolve4.mockResolvedValue(['148.253.209.181']);
    await verifyDns('site.example.com', '148.253.209.181');
    expect(setServers).toHaveBeenCalledWith(['1.1.1.1', '8.8.8.8']);
    expect(systemResolve4).not.toHaveBeenCalled();
  });

  it('ignores the stale answer the host would have given', async () => {
    publicResolve4.mockResolvedValue(['148.253.209.181']);
    systemResolve4.mockResolvedValue(['95.163.244.138']); // parking IP, cached locally
    await expect(verifyDns('site.example.com', '148.253.209.181')).resolves.toMatchObject({
      verified: true,
      actualIp: '148.253.209.181',
    });
  });

  it('falls back to the host resolver when public DNS is unreachable', async () => {
    publicResolve4.mockRejectedValue(Object.assign(new Error('timeout'), { code: 'ETIMEOUT' }));
    systemResolve4.mockResolvedValue(['148.253.209.181']);
    await expect(verifyDns('site.example.com', '148.253.209.181')).resolves.toMatchObject({
      verified: true,
    });
  });

  it('trusts a public "no such record" instead of retrying locally', async () => {
    publicResolve4.mockRejectedValue(
      Object.assign(new Error('queryA ENOTFOUND'), { code: 'ENOTFOUND' }),
    );
    const result = await verifyDns('nope.example.com', '148.253.209.181');
    expect(result.verified).toBe(false);
    expect(systemResolve4).not.toHaveBeenCalled();
  });
});
