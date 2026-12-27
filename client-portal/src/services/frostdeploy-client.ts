import { decrypt } from '../lib/crypto.js';
import type { PortalClient } from './client-service.js';

interface FrostDeployApiResult<T> {
  success: boolean;
  data?: T;
  error?: { message: string };
}

export interface RedeployResult {
  deploymentId: string;
  jobId: string;
  coalesced: boolean;
}

export async function triggerRedeploy(
  client: PortalClient,
  encryptionKey: string,
): Promise<RedeployResult> {
  const apiKey = decrypt(client.frostdeployApiKeyEncrypted, encryptionKey);
  const res = await fetch(
    `${client.frostdeployBaseUrl}/api/portal/projects/${client.frostdeployProjectId}/redeploy`,
    { method: 'POST', headers: { Authorization: `Bearer ${apiKey}` } },
  );
  const body = (await res.json()) as FrostDeployApiResult<RedeployResult>;
  if (!res.ok || !body.success || !body.data) {
    throw new Error(body.error?.message ?? `Не удалось запустить пересборку: ${res.status}`);
  }
  return body.data;
}

export async function fetchDeployStatus(
  client: PortalClient,
  encryptionKey: string,
): Promise<unknown> {
  const apiKey = decrypt(client.frostdeployApiKeyEncrypted, encryptionKey);
  const res = await fetch(
    `${client.frostdeployBaseUrl}/api/portal/projects/${client.frostdeployProjectId}/status`,
    { headers: { Authorization: `Bearer ${apiKey}` } },
  );
  const body = (await res.json()) as FrostDeployApiResult<unknown>;
  if (!res.ok || !body.success) {
    throw new Error(body.error?.message ?? 'Не удалось получить статус деплоя');
  }
  return body.data;
}
