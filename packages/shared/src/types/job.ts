import type { TriggeredBy } from './deployment.js';

export type JobType =
  | 'deploy'
  | 'rollback'
  | 'server_check'
  | 'cleanup'
  | 'backup'
  /** Granular restore of one project subtree from a restic snapshot (stage 7b). */
  | 'restore';

export type JobStatus = 'queued' | 'running' | 'success' | 'failed' | 'cancelled';

export interface Job {
  id: string;
  type: JobType;
  projectId: string | null;
  serverId: string | null;
  /** JSON payload; for deploy: { sha, force, triggeredBy, deploymentId } */
  payload: string;
  status: JobStatus;
  leaseExpiresAt: string | null;
  attempts: number;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface DeployJobPayload {
  sha: string;
  force: boolean;
  triggeredBy: TriggeredBy;
  deploymentId: string;
}

/**
 * Payload for a `backup`-type job (stage 4 orchestration —
 * server/src/services/backup-orchestrator.ts). `instance` selects which
 * systemd template unit to run (`fd-backup@<instance>`); it mirrors
 * `BackupInstance` in server/src/services/backup-provision.ts (kept as a
 * literal union here, not imported, so this server-agnostic package never
 * depends on server-only code).
 */
export interface BackupJobPayload {
  instance: 'platform' | 'sites';
  /** Set only for a snapshot triggered right before a deploy (stage-4 task 4). */
  predeploy?: boolean;
}
