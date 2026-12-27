import { describe, it, expect, vi } from 'vitest';
import type { Executor } from '../../lib/executor/types.js';
import {
  parseNodeMajor,
  nodeVersionMismatchLine,
  warnNodeVersionMismatch,
} from '../node-version.js';

/**
 * ROADMAP §9.5: `nodeVersion` записывается и нигде не применяется. Минимальная
 * честная реакция — сказать вслух, когда объявленное расходится с системным.
 */

function makeExecutor(exec: Executor['exec']): { executor: Executor; exec: Executor['exec'] } {
  const executor: Executor = {
    target: 'fake',
    exec,
    execShell: vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 })),
    writeFile: vi.fn(async () => {}),
    readFile: vi.fn(async () => ''),
    fileExists: vi.fn(async () => true),
  };
  return { executor, exec };
}

function okNode(version: string) {
  return makeExecutor(vi.fn(async () => ({ stdout: `${version}\n`, stderr: '', exitCode: 0 })));
}

describe('parseNodeMajor', () => {
  it.each([
    ['v22.14.0\n', '22'],
    ['v18.20.4', '18'],
    ['24.0.0', '24'],
  ])('%p → %p', (out, major) => {
    expect(parseNodeMajor(out)).toBe(major);
  });

  // Всё непонятное — «не знаем»: сообщать «просили 18, а на сервере неизвестно
  // что» это шум, а не диагностика.
  it.each(['', 'node: command not found', 'v', 'vX.Y.Z'])('%p → null', (out) => {
    expect(parseNodeMajor(out)).toBeNull();
  });
});

describe('warnNodeVersionMismatch', () => {
  it('говорит про КАЖДЫЙ сервис, чей объявленный мажор расходится с системным', async () => {
    const { executor } = okNode('v22.14.0');
    const lines: string[] = [];
    await warnNodeVersionMismatch(
      executor,
      [
        { name: 'web', nodeVersion: '18' },
        { name: 'api', nodeVersion: '22' },
        { name: 'bot', nodeVersion: '20' },
      ],
      (l) => lines.push(l),
    );
    expect(lines).toEqual([
      nodeVersionMismatchLine('web', '18', '22'),
      nodeVersionMismatchLine('bot', '20', '22'),
    ]);
    expect(lines[0]).toContain('не переключает версию рантайма');
  });

  it('молчит, когда версии совпали', async () => {
    const { executor } = okNode('v22.14.0');
    const lines: string[] = [];
    await warnNodeVersionMismatch(executor, [{ name: 'web', nodeVersion: '22' }], (l) =>
      lines.push(l),
    );
    expect(lines).toEqual([]);
  });

  // Правило 2: вопрос, который никто не задал, не стоит раундтрипа по SSH на
  // каждом деплое — и не имеет права добавить ни строки в лог (инвариант 7).
  it('не запускает node -v, если ни один сервис версию не объявил', async () => {
    const { executor, exec } = okNode('v22.14.0');
    const lines: string[] = [];
    await warnNodeVersionMismatch(
      executor,
      [
        { name: 'web', nodeVersion: null },
        { name: 'bot', nodeVersion: null },
      ],
      (l) => lines.push(l),
    );
    expect(exec).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
  });

  // Правило 1: best-effort. Не смогли прочитать системную версию — молчим,
  // деплой продолжается.
  it.each([
    [
      'ненулевой код',
      makeExecutor(vi.fn(async () => ({ stdout: '', stderr: 'no node', exitCode: 127 }))),
    ],
    [
      'брошенное исключение',
      makeExecutor(
        vi.fn(async () => {
          throw new Error('ssh closed');
        }),
      ),
    ],
    [
      'непонятный вывод',
      makeExecutor(vi.fn(async () => ({ stdout: 'wat', stderr: '', exitCode: 0 }))),
    ],
  ])('молчит при: %s', async (_why, { executor }) => {
    const lines: string[] = [];
    await expect(
      warnNodeVersionMismatch(executor, [{ name: 'web', nodeVersion: '18' }], (l) => lines.push(l)),
    ).resolves.toBeUndefined();
    expect(lines).toEqual([]);
  });

  // Приёмник лога тоже недоверенный: бросил он — деплой это не роняет.
  it('не бросает, даже если бросил приёмник лога', async () => {
    const { executor } = okNode('v22.14.0');
    await expect(
      warnNodeVersionMismatch(executor, [{ name: 'web', nodeVersion: '18' }], () => {
        throw new Error('sink is gone');
      }),
    ).resolves.toBeUndefined();
  });

  it('спрашивает системную версию РОВНО одной командой на весь деплой', async () => {
    const { executor, exec } = okNode('v22.14.0');
    await warnNodeVersionMismatch(
      executor,
      [
        { name: 'web', nodeVersion: '18' },
        { name: 'api', nodeVersion: '20' },
      ],
      () => {},
    );
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec).toHaveBeenCalledWith('node', ['-v'], expect.objectContaining({ timeout: 15_000 }));
  });
});
