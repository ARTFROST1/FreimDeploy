import { createProjectDatabase } from '@/api/projects';
import { triggerDeploy } from '@/api/deploys';

/** Never replace an imported connection string, including an empty placeholder. */
export function hasDatabaseUrl(vars: readonly { key: string }[]): boolean {
  return vars.some(({ key }) => key.trim() === 'DATABASE_URL');
}

/** Both wizard paths wait for provisioning before queueing any application work. */
export async function startFirstDeploy(projectId: string, managedDatabase: boolean) {
  const database = managedDatabase ? await createProjectDatabase(projectId) : null;
  const deploymentId = await triggerDeploy(projectId);
  return { deploymentId, warning: database?.warning };
}
