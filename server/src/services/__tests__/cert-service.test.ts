import { describe, it, expect, afterEach } from 'vitest';
import {
  getCertificateInfo,
  certificatesForDomains,
  clearCertificateCache,
  invalidateCertificateCache,
  type TlsProbe,
} from '../cert-service.js';

const NOW = Date.parse('2026-08-24T00:00:00Z');

describe('cert-service', () => {
  afterEach(() => clearCertificateCache());

  it('reports ok + daysLeft for a certificate that expires in the future', async () => {
    const probe: TlsProbe = async () => ({
      valid_to: 'Sep 23 00:00:00 2026 GMT', // 30 days after NOW
      issuer: { O: "Let's Encrypt" },
    });

    const info = await getCertificateInfo('example.com', { probe, now: () => NOW });

    expect(info).toEqual({
      domain: 'example.com',
      ok: true,
      validTo: 'Sep 23 00:00:00 2026 GMT',
      daysLeft: 30,
      issuer: "Let's Encrypt",
    });
  });

  it('still reports ok: true for an EXPIRED certificate — daysLeft goes negative, tone is a UI decision', async () => {
    const probe: TlsProbe = async () => ({
      valid_to: 'Aug 14 00:00:00 2026 GMT', // 10 days before NOW
    });

    const info = await getCertificateInfo('expired.example', { probe, now: () => NOW });

    expect(info.ok).toBe(true);
    expect(info.daysLeft).toBe(-10);
  });

  it('joins issuer.O when the peer certificate carries it as an array', async () => {
    const probe: TlsProbe = async () => ({
      valid_to: 'Sep 23 00:00:00 2026 GMT',
      issuer: { O: ['Org A', 'Org B'] },
    });

    const info = await getCertificateInfo('multi-org.example', { probe, now: () => NOW });

    expect(info.issuer).toBe('Org A, Org B');
  });

  it('reports ok: false, error: unreachable when the probe cannot complete a handshake', async () => {
    const probe: TlsProbe = async () => ({ error: 'unreachable' });

    const info = await getCertificateInfo('down.example', { probe, now: () => NOW });

    expect(info).toEqual({
      domain: 'down.example',
      ok: false,
      validTo: null,
      daysLeft: null,
      issuer: null,
      error: 'unreachable',
    });
  });

  it('never throws even if the probe itself rejects', async () => {
    const probe: TlsProbe = async () => {
      throw new Error('ECONNREFUSED');
    };

    const info = await getCertificateInfo('throws.example', { probe, now: () => NOW });

    expect(info.ok).toBe(false);
    expect(info.error).toBe('unreachable');
  });

  it('caches a result for the same domain — the probe runs once within the TTL', async () => {
    let calls = 0;
    const probe: TlsProbe = async () => {
      calls++;
      return { valid_to: 'Sep 23 00:00:00 2026 GMT' };
    };

    await getCertificateInfo('cached.example', { probe, now: () => NOW });
    await getCertificateInfo('cached.example', { probe, now: () => NOW + 1000 });

    expect(calls).toBe(1);
  });

  it('re-probes once the 1h success cache TTL has elapsed', async () => {
    let calls = 0;
    const probe: TlsProbe = async () => {
      calls++;
      return { valid_to: 'Sep 23 00:00:00 2026 GMT' };
    };

    await getCertificateInfo('ttl.example', { probe, now: () => NOW });
    await getCertificateInfo('ttl.example', { probe, now: () => NOW + 60 * 60 * 1000 + 1 });

    expect(calls).toBe(2);
  });

  // Review fix-wave 1, I4: an ok:false result must not linger for a full
  // hour — that is exactly the window right after attaching a domain, when
  // an owner is actively watching the panel for DNS/TLS to come up.
  describe('error results get a shorter TTL than success (I4)', () => {
    it('re-probes an unreachable domain after 5 minutes, well before the 1h success TTL', async () => {
      let calls = 0;
      const probe: TlsProbe = async () => {
        calls++;
        return { error: 'unreachable' };
      };

      await getCertificateInfo('flaky.example', { probe, now: () => NOW });
      // Still within the old 1h TTL, but past the new 5-minute error TTL.
      await getCertificateInfo('flaky.example', { probe, now: () => NOW + 5 * 60 * 1000 + 1 });

      expect(calls).toBe(2);
    });

    it('still caches an unreachable result for the first 5 minutes', async () => {
      let calls = 0;
      const probe: TlsProbe = async () => {
        calls++;
        return { error: 'unreachable' };
      };

      await getCertificateInfo('flaky2.example', { probe, now: () => NOW });
      await getCertificateInfo('flaky2.example', { probe, now: () => NOW + 60 * 1000 });

      expect(calls).toBe(1);
    });

    it('a successful result keeps the full 1h TTL even though errors now expire sooner', async () => {
      let calls = 0;
      const probe: TlsProbe = async () => {
        calls++;
        return { valid_to: 'Sep 23 00:00:00 2026 GMT' };
      };

      await getCertificateInfo('healthy.example', { probe, now: () => NOW });
      await getCertificateInfo('healthy.example', { probe, now: () => NOW + 30 * 60 * 1000 });

      expect(calls).toBe(1);
    });
  });

  describe('invalidateCertificateCache (I4)', () => {
    it('forces a re-probe on the next call for that domain', async () => {
      let calls = 0;
      const probe: TlsProbe = async () => {
        calls++;
        return { valid_to: 'Sep 23 00:00:00 2026 GMT' };
      };

      await getCertificateInfo('attach.example', { probe, now: () => NOW });
      invalidateCertificateCache('attach.example');
      await getCertificateInfo('attach.example', { probe, now: () => NOW + 1 });

      expect(calls).toBe(2);
    });

    it('is a no-op for a domain that was never cached', () => {
      expect(() => invalidateCertificateCache('never-probed.example')).not.toThrow();
    });

    it('does not affect a different domain’s cached entry', async () => {
      let calls = 0;
      const probe: TlsProbe = async () => {
        calls++;
        return { valid_to: 'Sep 23 00:00:00 2026 GMT' };
      };

      await getCertificateInfo('keep.example', { probe, now: () => NOW });
      invalidateCertificateCache('other.example');
      await getCertificateInfo('keep.example', { probe, now: () => NOW + 1 });

      expect(calls).toBe(1);
    });
  });

  /**
   * ROADMAP §3.3-остаток. Кэш здесь спасал только ПОСЛЕДОВАТЕЛЬНЫХ читателей:
   * пока первая проба летит, кэш ещё пуст, и каждый параллельный промах
   * открывал СВОЙ TLS-хендшейк. Заметнее всего это ровно в окне без кэша —
   * первая минута после привязки домена и короткий TTL ошибки, когда владелец
   * жмёт «обновить» на вкладке «Домен».
   */
  describe('single-flight по домену (§3.3-остаток)', () => {
    it('N параллельных промахов по одному домену дают ОДИН хендшейк', async () => {
      let calls = 0;
      let release: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const probe: TlsProbe = async () => {
        calls++;
        await gate;
        return { valid_to: 'Sep 23 00:00:00 2026 GMT' };
      };

      const flights = [
        getCertificateInfo('busy.example', { probe, now: () => NOW }),
        getCertificateInfo('busy.example', { probe, now: () => NOW }),
        getCertificateInfo('busy.example', { probe, now: () => NOW }),
      ];
      release!();
      const results = await Promise.all(flights);

      expect(calls).toBe(1);
      expect(results.every((r) => r.ok && r.validTo === 'Sep 23 00:00:00 2026 GMT')).toBe(true);
    });

    it('разные домены не делят полёт', async () => {
      let calls = 0;
      const probe: TlsProbe = async () => {
        calls++;
        return { valid_to: 'Sep 23 00:00:00 2026 GMT' };
      };

      await Promise.all([
        getCertificateInfo('one.example', { probe, now: () => NOW }),
        getCertificateInfo('two.example', { probe, now: () => NOW }),
      ]);

      expect(calls).toBe(2);
    });

    it('после завершения полёта следующий промах пробует заново', async () => {
      let calls = 0;
      const probe: TlsProbe = async () => {
        calls++;
        return { error: 'unreachable' };
      };

      await Promise.all([
        getCertificateInfo('gone.example', { probe, now: () => NOW }),
        getCertificateInfo('gone.example', { probe, now: () => NOW }),
      ]);
      expect(calls).toBe(1);

      // За пределами TTL ошибки — полёт давно закрыт, значит новая проба.
      await getCertificateInfo('gone.example', { probe, now: () => NOW + 5 * 60 * 1000 + 1 });
      expect(calls).toBe(2);
    });

    it('invalidateCertificateCache бросает и летящий полёт: он не запишет свой результат в кэш', async () => {
      let calls = 0;
      let release: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const probe: TlsProbe = async () => {
        calls++;
        if (calls === 1) await gate;
        return { valid_to: 'Sep 23 00:00:00 2026 GMT' };
      };

      const flying = getCertificateInfo('attach2.example', { probe, now: () => NOW });
      // Домен только что привязали/отвязали — результат в полёте больше не про
      // то состояние, которое спрашивают дальше.
      invalidateCertificateCache('attach2.example');
      release!();
      await flying;

      await getCertificateInfo('attach2.example', { probe, now: () => NOW + 1 });
      expect(calls).toBe(2);
    });

    it('брошенная проба не оставляет висящий полёт — следующий вызов пробует снова', async () => {
      let calls = 0;
      const probe: TlsProbe = async () => {
        calls++;
        throw new Error('boom');
      };

      // `getCertificateInfo` никогда не бросает: любой сбой схлопывается в
      // ok:false. Важно, что полёт при этом закрывается.
      const info = await getCertificateInfo('throwy.example', { probe, now: () => NOW });
      expect(info.ok).toBe(false);

      await getCertificateInfo('throwy.example', { probe, now: () => NOW + 5 * 60 * 1000 + 1 });
      expect(calls).toBe(2);
    });
  });

  it('certificatesForDomains resolves every domain in parallel', async () => {
    const probe: TlsProbe = async (domain) => ({
      valid_to: 'Sep 23 00:00:00 2026 GMT',
      issuer: { O: domain },
    });

    const infos = await certificatesForDomains(['a.example', 'b.example'], {
      probe,
      now: () => NOW,
    });

    expect(infos.map((i) => i.domain)).toEqual(['a.example', 'b.example']);
    expect(infos.every((i) => i.ok)).toBe(true);
  });
});
