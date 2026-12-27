import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createProjectDatabase } from '@/api/projects';
import { triggerDeploy } from '@/api/deploys';
import { hasDatabaseUrl, startFirstDeploy } from '../first-deploy';

vi.mock('@/api/projects', () => ({ createProjectDatabase: vi.fn() }));
vi.mock('@/api/deploys', () => ({ triggerDeploy: vi.fn() }));

beforeEach(() => vi.resetAllMocks());

describe('first deployment database preparation', () => {
  it('does not queue a deployment while provisioning is pending', async () => {
    let finish!: (value: Awaited<ReturnType<typeof createProjectDatabase>>) => void;
    vi.mocked(createProjectDatabase).mockImplementation(
      () =>
        new Promise((r) => {
          finish = r;
        }),
    );
    vi.mocked(triggerDeploy).mockResolvedValue('deployment');
    const pending = startFirstDeploy('project', true);
    expect(createProjectDatabase).toHaveBeenCalledWith('project');
    expect(triggerDeploy).not.toHaveBeenCalled();
    finish({ warning: 'backup warning' } as Awaited<ReturnType<typeof createProjectDatabase>>);
    await expect(pending).resolves.toEqual({
      deploymentId: 'deployment',
      warning: 'backup warning',
    });
    expect(triggerDeploy).toHaveBeenCalledWith('project');
  });

  it('never starts the application after a provisioning failure', async () => {
    vi.mocked(createProjectDatabase).mockRejectedValue(new Error('ENV_KEY_TAKEN'));
    await expect(startFirstDeploy('project', true)).rejects.toThrow('ENV_KEY_TAKEN');
    expect(triggerDeploy).not.toHaveBeenCalled();
  });

  it('leaves projects without the opt-in on the existing deployment path', async () => {
    vi.mocked(triggerDeploy).mockResolvedValue('deployment');
    await expect(startFirstDeploy('project', false)).resolves.toEqual({
      deploymentId: 'deployment',
      warning: undefined,
    });
    expect(createProjectDatabase).not.toHaveBeenCalled();
  });

  it('preserves the database when queueing fails and reports the error', async () => {
    vi.mocked(createProjectDatabase).mockResolvedValue({ warning: '' } as Awaited<
      ReturnType<typeof createProjectDatabase>
    >);
    vi.mocked(triggerDeploy).mockRejectedValue(new Error('queue failed'));
    await expect(startFirstDeploy('project', true)).rejects.toThrow('queue failed');
    expect(createProjectDatabase).toHaveBeenCalledTimes(1);
  });

  it('protects imported DATABASE_URL even when its value is empty', () => {
    expect(hasDatabaseUrl([{ key: 'DATABASE_URL' }])).toBe(true);
    expect(hasDatabaseUrl([{ key: ' DATABASE_URL ' }])).toBe(true);
    expect(hasDatabaseUrl([{ key: 'OTHER_URL' }])).toBe(false);
    expect(hasDatabaseUrl([])).toBe(false);
  });

  it('wires both wizard paths to provisioning and suppresses automatic first deploy', () => {
    const page = readFileSync(resolve(import.meta.dirname, '../../pages/new-project.tsx'), 'utf8');
    expect(page).toContain('useManagedDatabase ? { skipInitialDeploy: true }');
    expect(page).toContain('startFirstDeploy(project.id, true)');
    expect(page).toContain('startFirstDeploy(project.id, useManagedDatabase)');
    expect(page).toContain('form.managedDatabase && !isGuest && !hasDatabaseUrl(form.envVars)');
    expect(page).not.toContain('await triggerDeploy(');
    expect(page.match(/throw new PartialFailureError\(project.id, err\)/g)).toHaveLength(2);
  });
});
