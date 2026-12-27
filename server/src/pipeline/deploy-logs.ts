import { asc, eq } from 'drizzle-orm';
import type { DbClient } from '@fd/db';
import { deploymentLogs } from '@fd/db';
import { redactSecrets } from '../lib/executor/spawn.js';
import { redactSecretsInText } from '../lib/secret-patterns.js';

/**
 * Deploy logs live in the deployment_logs table (append-only chunks), not in
 * RAM and not in a TEXT column on the deployment row. A control-plane restart
 * loses nothing; SSE reconnects replay from here.
 *
 * Redaction happens HERE as the last line of defence: these rows are permanent,
 * are replayed to every SSE reconnect, and are uploaded to S3 by the backup job.
 * A build that echoes its environment (`printenv`, `set -x`, a framework
 * dumping config on error) would otherwise persist live secrets forever
 * (AUDIT Zone B/C/F). Callers additionally apply value-based masking for the
 * specific project's secrets — see `redactValues`.
 *
 * `redactSecretsInText` (task П2) is applied HERE too, independently of
 * `redactSecrets` inside the executor: a deploy-log chunk is not always
 * executor output — pipeline code also writes panel-authored lines directly
 * (step names, env-diff summaries, error messages it builds itself), which
 * never pass through spawn.ts's redaction at all. This sink is the one place
 * that sees every chunk regardless of where it came from.
 */
export function appendDeployLog(
  db: DbClient,
  deploymentId: string,
  seq: number,
  chunk: string,
): void {
  db.insert(deploymentLogs)
    .values({ deploymentId, seq, chunk: redactSecretsInText(redactSecrets(chunk)) })
    .run();
}

export function readDeployLog(db: DbClient, deploymentId: string, afterSeq = 0): string[] {
  return db
    .select({ chunk: deploymentLogs.chunk, seq: deploymentLogs.seq })
    .from(deploymentLogs)
    .where(eq(deploymentLogs.deploymentId, deploymentId))
    .orderBy(asc(deploymentLogs.seq))
    .all()
    .filter((r) => r.seq > afterSeq)
    .map((r) => r.chunk);
}
