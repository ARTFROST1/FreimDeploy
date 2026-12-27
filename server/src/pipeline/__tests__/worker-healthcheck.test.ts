import { describe, it, expect } from 'vitest';
import { workerHealthCheck } from '../deploy-pipeline.js';

function execWith(props: { activeState: string; subState: string; nRestarts: number }) {
  return {
    target: 't',
    exec: async () => ({
      exitCode: 0,
      // Key=value in live systemd 252's order (NRestarts first) — see unitProps.
      stdout: `NRestarts=${props.nRestarts}\nActiveState=${props.activeState}\nSubState=${props.subState}`,
      stderr: '',
    }),
  } as any;
}

describe('workerHealthCheck', () => {
  it('passes when active/running and restarts stable', async () => {
    const ok = await workerHealthCheck(
      execWith({ activeState: 'active', subState: 'running', nRestarts: 0 }),
      'fd-x-bot',
      0,
      () => {},
      0,
    );
    expect(ok).toBe(true);
  });

  it('fails on crash loop (NRestarts grew)', async () => {
    const ok = await workerHealthCheck(
      execWith({ activeState: 'active', subState: 'running', nRestarts: 3 }),
      'fd-x-bot',
      0,
      () => {},
      0,
    );
    expect(ok).toBe(false);
  });

  it('fails when unit is failed', async () => {
    const ok = await workerHealthCheck(
      execWith({ activeState: 'failed', subState: 'failed', nRestarts: 0 }),
      'fd-x-bot',
      0,
      () => {},
      0,
    );
    expect(ok).toBe(false);
  });
});
