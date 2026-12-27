import { describe, it, expect } from 'vitest';
import { buildAgentBucketPolicy, bucketPolicyCaveat } from '../bucket-policy.js';

/**
 * Stage 9, task 1 — spec §6.3/§16's explicit unit requirements: the Deny MUST
 * cover DeleteObjectVersion and PutLifecycleConfiguration, the Allow MUST
 * cover repo/locks/* — otherwise the append-only story has holes (lifecycle
 * rules delete without a DELETE request; orphaned locks brick the repo).
 */

interface Statement {
  Effect: 'Allow' | 'Deny';
  Action: string[];
  Resource: string[];
}

function statements(policy: unknown): Statement[] {
  return (policy as { Statement: Statement[] }).Statement;
}

describe('buildAgentBucketPolicy', () => {
  const policy = buildAgentBucketPolicy('fd-backups-srv-7');
  const all = statements(policy);
  const denies = all.filter((s) => s.Effect === 'Deny');
  const allows = all.filter((s) => s.Effect === 'Allow');

  it('denies DeleteObject AND DeleteObjectVersion on the repository data', () => {
    const deny = denies.find((s) => s.Action.includes('s3:DeleteObject'));
    expect(deny).toBeDefined();
    expect(deny!.Action).toContain('s3:DeleteObjectVersion');
    for (const suffix of [
      'repo/data/*',
      'repo/index/*',
      'repo/snapshots/*',
      'repo/keys/*',
      'repo/config',
    ]) {
      expect(deny!.Resource).toContain(`arn:aws:s3:::fd-backups-srv-7/${suffix}`);
    }
  });

  it('denies PutLifecycleConfiguration — the most common hole in home-made append-only policies', () => {
    expect(denies.some((s) => s.Action.includes('s3:PutLifecycleConfiguration'))).toBe(true);
  });

  it('explicitly allows delete under repo/locks/* — restic must clear its own locks', () => {
    const locks = allows.find((s) =>
      s.Resource.includes('arn:aws:s3:::fd-backups-srv-7/repo/locks/*'),
    );
    expect(locks).toBeDefined();
    expect(locks!.Action).toContain('s3:DeleteObject');
  });

  it('allows Put/Get/List for the agent', () => {
    const actions = allows.flatMap((s) => s.Action);
    for (const a of ['s3:PutObject', 's3:GetObject', 's3:ListBucket']) {
      expect(actions).toContain(a);
    }
  });

  it('never grants DeleteObject outside locks/', () => {
    for (const s of allows) {
      if (!s.Action.includes('s3:DeleteObject')) continue;
      expect(s.Resource.every((r) => r.endsWith('/repo/locks/*'))).toBe(true);
    }
  });
});

/**
 * BKP-F23 — оговорка провайдера едет вместе с политикой.
 *
 * Живой прогон 2026-09-02 показал: Cloud.ru эту политику хранит и не
 * применяет, а два её действия вовсе отвергает. Молча отдавать такой JSON
 * нельзя — владелец вставит его в консоль и в лучшем случае получит
 * MalformedPolicy, в худшем поставит галочку «ограничено политикой».
 * Сама политика при этом остаётся корректным S3 и нужна для провайдеров,
 * которые её ИСПОЛНЯЮТ, — поэтому оговорка привязана к endpoint, а не
 * зашита в генератор.
 */
describe('bucketPolicyCaveat (BKP-F23)', () => {
  it('предупреждает для Cloud.ru', () => {
    const c = bucketPolicyCaveat('https://s3.cloud.ru');
    expect(c).toBeTruthy();
    expect(c).toContain('НЕ ПРИМЕНЯЕТ');
    // Ссылка на runbook — чтобы читатель попал в разбор, а не гадал.
    expect(c).toContain('10-bucket-hardening.md');
  });

  it('ловит поддомены cloud.ru, но не однокоренные чужие хосты', () => {
    expect(bucketPolicyCaveat('https://s3.storage.cloud.ru')).toBeTruthy();
    expect(bucketPolicyCaveat('https://cloud.ru')).toBeTruthy();
    // `notcloud.ru` и `cloud.ru.evil.com` — не Cloud.ru; наивный includes()
    // соврал бы на обоих.
    expect(bucketPolicyCaveat('https://notcloud.ru')).toBeNull();
    expect(bucketPolicyCaveat('https://cloud.ru.evil.example')).toBeNull();
  });

  it('молчит для провайдеров, которые политику исполняют', () => {
    expect(bucketPolicyCaveat('https://s3.amazonaws.com')).toBeNull();
    expect(bucketPolicyCaveat('https://minio.local:9000')).toBeNull();
  });

  it('не падает на мусорном endpoint', () => {
    expect(bucketPolicyCaveat('не-url')).toBeNull();
    expect(bucketPolicyCaveat('')).toBeNull();
  });
});
