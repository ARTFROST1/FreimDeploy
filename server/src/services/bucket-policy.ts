/**
 * Append-only bucket policy for the backup agent's S3 key (stage 9, task 1 —
 * docs/superpowers/plans/2026-08-16-backups-stage9-docs.md; spec §6.3).
 *
 * The panel does NOT apply this automatically — its API key has no duty to
 * hold PutBucketPolicy (security.md invariant 10). The owner pastes the JSON
 * into the provider's console by hand (docs/runbooks/10-bucket-hardening.md);
 * `GET /api/backups/servers/:id/bucket-policy` serves it pre-filled.
 *
 * Shape (spec §6.3, each line load-bearing):
 *  - Allow Put/Get/List — the agent writes and reads its repository;
 *  - Deny DeleteObject AND DeleteObjectVersion on repo/data|index|snapshots|
 *    keys|config — a versioned bucket without the Version deny is not
 *    append-only at all;
 *  - Deny PutLifecycleConfiguration — otherwise objects are deleted not by a
 *    DELETE request but by a planted lifecycle rule (the most common hole in
 *    home-made append-only policies);
 *  - explicit Allow delete on repo/locks/* — restic must remove its own lock
 *    files or the repository jams on orphaned locks within days.
 *
 * `<AGENT_KEY_PRINCIPAL>` stays a placeholder: the principal ARN format is
 * provider-specific (Cloud.ru's differs from AWS), and the runbook tells the
 * owner what to substitute. Everything else is exact.
 */

export interface BucketPolicyStatement {
  Sid: string;
  Effect: 'Allow' | 'Deny';
  Principal: { AWS: string };
  Action: string[];
  Resource: string[];
}

export interface BucketPolicy {
  Version: '2012-10-17';
  Statement: BucketPolicyStatement[];
}

const PROTECTED_SUFFIXES = [
  'repo/data/*',
  'repo/index/*',
  'repo/snapshots/*',
  'repo/keys/*',
  'repo/config',
];

export function buildAgentBucketPolicy(bucket: string): BucketPolicy {
  const arn = (suffix: string): string => `arn:aws:s3:::${bucket}/${suffix}`;
  const principal = { AWS: '<AGENT_KEY_PRINCIPAL>' };

  return {
    Version: '2012-10-17',
    Statement: [
      {
        Sid: 'AgentReadWrite',
        Effect: 'Allow',
        Principal: principal,
        Action: ['s3:PutObject', 's3:GetObject'],
        Resource: [arn('*')],
      },
      {
        Sid: 'AgentList',
        Effect: 'Allow',
        Principal: principal,
        Action: ['s3:ListBucket'],
        Resource: [`arn:aws:s3:::${bucket}`],
      },
      {
        Sid: 'AgentLockCleanup',
        Effect: 'Allow',
        Principal: principal,
        Action: ['s3:DeleteObject'],
        Resource: [arn('repo/locks/*')],
      },
      {
        Sid: 'DenyRepositoryDeletion',
        Effect: 'Deny',
        Principal: principal,
        Action: ['s3:DeleteObject', 's3:DeleteObjectVersion'],
        Resource: PROTECTED_SUFFIXES.map(arn),
      },
      {
        Sid: 'DenyLifecycleBackdoor',
        Effect: 'Deny',
        Principal: principal,
        Action: ['s3:PutLifecycleConfiguration'],
        Resource: [`arn:aws:s3:::${bucket}`],
      },
    ],
  };
}

/**
 * Оговорка провайдера к политике выше (BKP-F23, живой прогон 2026-09-02).
 *
 * Политика — корректный S3 и работает у провайдеров, которые применяют
 * bucket policy к своим же ключам. Cloud.ru Evolution — не из них: он
 * политику ПРИНИМАЕТ, хранит и возвращает нормализованной, но не применяет
 * ни к агентскому ключу, ни к полному, ни даже при `Principal: "*"`; а два
 * несущих действия (`s3:DeleteObjectVersion`, `s3:PutLifecycleConfiguration`)
 * его движок не знает вовсе и отвергает JSON целиком как `MalformedPolicy`.
 *
 * Отдавать такой JSON молча нельзя: владелец вставит его в консоль, получит
 * ошибку — и в лучшем случае пойдёт разбираться, в худшем поставит галочку
 * «ограничено политикой» в чек-листе runbook 10. Второе опаснее отсутствия
 * защиты, потому что закрывает вопрос.
 */
export function bucketPolicyCaveat(endpoint: string): string | null {
  let host: string;
  try {
    host = new URL(endpoint).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (host !== 'cloud.ru' && !host.endsWith('.cloud.ru')) return null;
  return (
    'Cloud.ru эту политику НЕ ПРИМЕНЯЕТ (проверено 2026-09-02, BKP-F23): ' +
    'действия s3:DeleteObjectVersion и s3:PutLifecycleConfiguration его движок ' +
    'не знает и отвергает JSON целиком, а урезанная политика сохраняется, но не ' +
    'ограничивает ключи своего тенанта. Append-only на Cloud.ru этим способом ' +
    'не строится — см. docs/runbooks/10-bucket-hardening.md §3.'
  );
}
