import { describe, it, expect } from 'vitest';
import { journalTailHeader, journalTailFooter, JOURNAL_TAIL_LINES } from '@fd/shared';
import { logUnitJournalTail } from '../journal-tail.js';
import type { Executor } from '../../lib/executor/types.js';

/**
 * §3.38(а). Живой отказ 30.08: в консоли деплоя стояла ЕДИНСТВЕННАЯ строка
 * «Health check failed on :4300/ after 5 attempts», а настоящая причина
 * (`Error: ENOENT … mkdir '…/website/data/drafts'`) лежала в `journalctl -u
 * fd-<проект>` на чужом сервере — то есть там, куда владелец панели по
 * определению не ходит. Процесс печатает причину перед смертью; задача — не
 * потерять её.
 */

function fakeExecutor(impl: (cmd: string, args: string[]) => Promise<unknown> | unknown): Executor {
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const ex = {
    target: 'test',
    calls,
    async exec(cmd: string, args: string[]) {
      calls.push({ cmd, args });
      return await impl(cmd, args);
    },
  } as unknown as Executor & { calls: Array<{ cmd: string; args: string[] }> };
  return ex;
}

function collect() {
  const lines: string[] = [];
  return { lines, log: (l: string) => lines.push(l) };
}

describe('logUnitJournalTail (§3.38а — хвост журнала юнита при провале health-check)', () => {
  it('спрашивает journalctl ровно про этот юнит и кладёт хвост в лог деплоя', async () => {
    const executor = fakeExecutor(() => ({
      exitCode: 0,
      stdout:
        'Aug 30 15:42:01 host fd-fno[1]: Error: ENOENT\nAug 30 15:42:01 host fd-fno[1]: at mkdir\n',
      stderr: '',
    }));
    const { lines, log } = collect();

    await logUnitJournalTail(executor, 'fd-fno', log);

    const calls = (executor as unknown as { calls: Array<{ cmd: string; args: string[] }> }).calls;
    expect(calls).toHaveLength(1);
    expect(calls[0]!.cmd).toBe('journalctl');
    expect(calls[0]!.args).toEqual([
      '-u',
      'fd-fno',
      '-n',
      String(JOURNAL_TAIL_LINES),
      '--no-pager',
      '--output=short',
    ]);

    expect(lines).toEqual([
      journalTailHeader('fd-fno', JOURNAL_TAIL_LINES),
      'Aug 30 15:42:01 host fd-fno[1]: Error: ENOENT',
      'Aug 30 15:42:01 host fd-fno[1]: at mkdir',
      journalTailFooter('fd-fno'),
    ]);
  });

  it('редактирует секреты из чужого вывода — процесс мог напечатать что угодно', async () => {
    const executor = fakeExecutor(() => ({
      exitCode: 0,
      stdout: 'Aug 30 15:42:01 host app[1]: token=ghp_0123456789012345678901234567890123456\n',
      stderr: '',
    }));
    const { lines, log } = collect();

    await logUnitJournalTail(executor, 'fd-fno', log);

    expect(lines.join('\n')).not.toContain('ghp_0123456789012345678901234567890123456');
    expect(lines.join('\n')).toContain('***');
  });

  it('пустой журнал — честная строка, а не пустая рамка', async () => {
    const executor = fakeExecutor(() => ({
      exitCode: 0,
      stdout: '-- No entries --\n',
      stderr: '',
    }));
    const { lines, log } = collect();

    await logUnitJournalTail(executor, 'fd-fno', log);

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('fd-fno');
    expect(lines[0]).toMatch(/пуст/);
  });

  it('journalctl нет или он отказал — предупреждение, и никакого броска (best-effort)', async () => {
    const executor = fakeExecutor(() => {
      throw new Error('spawn journalctl ENOENT');
    });
    const { lines, log } = collect();

    await expect(logUnitJournalTail(executor, 'fd-fno', log)).resolves.toBeUndefined();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/недоступен/);
  });

  it('ненулевой код journalctl тоже не роняет деплой', async () => {
    const executor = fakeExecutor(() => ({
      exitCode: 1,
      stdout: '',
      stderr: 'No journal files were opened due to insufficient permissions.',
    }));
    const { lines, log } = collect();

    await logUnitJournalTail(executor, 'fd-fno', log);

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/недоступен/);
    expect(lines[0]).toContain('insufficient permissions');
  });

  it('отказ самого логгера не превращается в отказ деплоя', async () => {
    const executor = fakeExecutor(() => ({ exitCode: 0, stdout: 'boom\n', stderr: '' }));
    await expect(
      logUnitJournalTail(executor, 'fd-fno', () => {
        throw new Error('log sink is gone');
      }),
    ).resolves.toBeUndefined();
  });

  it('имя юнита проверяется — в argv не уезжает что попало', async () => {
    const executor = fakeExecutor(() => ({ exitCode: 0, stdout: 'x\n', stderr: '' }));
    const { lines, log } = collect();

    await logUnitJournalTail(executor, '--output=cat', log);

    const calls = (executor as unknown as { calls: Array<{ cmd: string; args: string[] }> }).calls;
    expect(calls).toHaveLength(0);
    expect(lines).toEqual([]);
  });
});
