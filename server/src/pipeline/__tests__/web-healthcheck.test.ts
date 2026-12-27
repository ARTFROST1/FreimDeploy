import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { webHealthCheck, HEALTH_RETRIES } from '../deploy-pipeline.js';

// Бэкоффы между попытками настоящие (0.5/1/2/4 с) — с реальными таймерами один
// полный отказ стоил бы 7.5 секунды.
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

/** Executor, чей curl отдаёт коды из `codes` по одному на попытку. */
function execWithCodes(codes: number[]) {
  let i = 0;
  return {
    target: 't',
    execShell: async () => ({
      exitCode: codes[Math.min(i++, codes.length - 1)]!,
      stdout: '',
      stderr: '',
    }),
  } as never;
}

/** Прогоняет проверку, проматывая её паузы. */
async function run(codes: number[]): Promise<{ ok: boolean; lines: string[] }> {
  const lines: string[] = [];
  const pending = webHealthCheck(execWithCodes(codes), 4300, '/', (l) => lines.push(l));
  await vi.runAllTimersAsync();
  return { ok: await pending, lines };
}

/**
 * §3.47/#20. Первая попытка web-healthcheck'а стреляет сразу после
 * `systemctl restart`, а systemd возвращает управление, когда процесс ЗАПУЩЕН,
 * а не когда он забиндил порт. Промах на первой попытке — норма, а не отказ:
 * лог каждого успешного node-деплоя открывался строкой
 * «Health check attempt 1/5 failed», и владелец шёл искать поломку там, где её
 * нет. Тайминги и число попыток при этом не тронуты (шаги и бюджеты e2e
 * прежние) — изменилось только то, что платформа СЧИТАЕТ ошибкой.
 */
describe('webHealthCheck — шум первой попытки (§3.47/#20)', () => {
  it('молчит, когда сервис ответил сразу', async () => {
    const { ok, lines } = await run([0]);
    expect(ok).toBe(true);
    expect(lines).toEqual([]);
  });

  it('не называет ошибкой первый промах, а подтверждает восстановление', async () => {
    const { ok, lines } = await run([7, 0]);
    expect(ok).toBe(true);
    expect(lines).toEqual([`Health check passed on attempt 2/${HEALTH_RETRIES}`]);
  });

  it('со второй попытки промах — снова ошибка, и нумерация прежняя', async () => {
    const { ok, lines } = await run([7, 7, 0]);
    expect(ok).toBe(true);
    expect(lines).toEqual([
      `Health check attempt 2/${HEALTH_RETRIES} failed`,
      `Health check passed on attempt 3/${HEALTH_RETRIES}`,
    ]);
  });

  it('настоящий отказ по-прежнему громкий', async () => {
    const { ok, lines } = await run([7]);
    expect(ok).toBe(false);
    // Попыток по-прежнему HEALTH_RETRIES; молчит только первая — «упало после
    // N попыток» договаривает сам бросающий вызов в пайплайне.
    expect(lines).toEqual([
      `Health check attempt 2/${HEALTH_RETRIES} failed`,
      `Health check attempt 3/${HEALTH_RETRIES} failed`,
      `Health check attempt 4/${HEALTH_RETRIES} failed`,
      `Health check attempt 5/${HEALTH_RETRIES} failed`,
    ]);
  });
});
