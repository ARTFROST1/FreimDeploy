/**
 * §3.20 — `spawnStream` против НАСТОЯЩЕГО дочернего процесса.
 *
 * Существует ради одного свойства, которое нельзя доказать заглушкой: байты
 * должны доехать без единого преобразования. `spawnCollect` декодирует stdout
 * как UTF-8 и склеивает строки — для текстового вывода панельных команд это
 * правильно, а для `pg_dump -Fc` это тихая порча: каждая невалидная
 * UTF-8-последовательность превращается в U+FFFD, и владелец получает архив,
 * который `pg_restore` откроет и не сможет дочитать. Обход через base64 эту
 * порчу лечил, но держал ВЕСЬ архив (плюс его на треть более толстую
 * base64-форму) в куче панели — а панель это процесс с root-доступом по SSH ко
 * всем управляемым серверам, её память не ресурс одного проекта.
 */
import { describe, it, expect } from 'vitest';
import { spawnStream } from '../spawn';
import { LocalExecutor } from '../local';
import { GuardedExecutor } from '../guard';

const collect = async (stream: NodeJS.ReadableStream): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
};

describe('spawnStream', () => {
  it('отдаёт байты, которые не переживают UTF-8-раундтрип', async () => {
    // 0xff и 0xfe невалидны в UTF-8, 0x00 обрывает C-строки — ровно то, чем
    // начинается заголовок custom-format архива PostgreSQL.
    const running = spawnStream(process.execPath, [
      '-e',
      'process.stdout.write(Buffer.from([0x50,0x47,0x44,0x4d,0x50,0xff,0xfe,0x00,0x01]))',
    ]);
    const bytes = await collect(running.stdout);
    const { exitCode } = await running.done;

    expect(exitCode).toBe(0);
    expect([...bytes]).toEqual([0x50, 0x47, 0x44, 0x4d, 0x50, 0xff, 0xfe, 0x00, 0x01]);
  });

  it('код возврата и stderr приезжают отдельно от stdout', async () => {
    const running = spawnStream('sh', ['-c', 'printf ok; echo boom >&2; exit 3']);
    const bytes = await collect(running.stdout);
    const { exitCode, stderr } = await running.done;

    // Диагностика НЕ попадает в архив: в потоке только то, что напечатал stdout.
    expect(bytes.toString()).toBe('ok');
    expect(exitCode).toBe(3);
    expect(stderr).toContain('boom');
  });

  it('никогда не бросает: неудачный запуск — это код возврата и текст', async () => {
    // Одно место, куда смотрит вызывающий, вместо двух (исключение ИЛИ код).
    const running = spawnStream('this-binary-does-not-exist-fd', []);
    const { exitCode, stderr } = await running.done;
    expect(exitCode).not.toBe(0);
    expect(stderr).toMatch(/Failed to execute/);
  });

  it('таймаут убивает группу процессов, а не только прямого ребёнка', async () => {
    // `sh -c 'sleep …'` порождает потомка, который держит те же трубы: убийство
    // одного лишь ребёнка оставило бы `done` висеть навсегда.
    const running = spawnStream('sh', ['-c', 'sleep 30'], { timeout: 150 });
    const { exitCode, stderr } = await running.done;
    expect(exitCode).toBe(124);
    expect(stderr).toMatch(/timed out/);
  });

  it('stderr ограничен сверху — падение потоком текста не второй способ съесть память', async () => {
    // `printf` — встроенная команда шелла: 400 КБ без единого подпроцесса,
    // иначе тест зависел бы от загрузки машины, а не от кода.
    const running = spawnStream('sh', [
      '-c',
      'i=0; while [ $i -lt 400 ]; do printf "%01024d" 0 >&2; i=$((i+1)); done; exit 1',
    ]);
    await collect(running.stdout);
    const { stderr } = await running.done;
    // 64 КБ потолка — с запасом на последний чанк, который целиком дописывается.
    expect(stderr.length).toBeLessThan(80 * 1024);
  });
});

describe('какие транспорты умеют стримить (§3.20)', () => {
  it('локальный умеет — он и так порождает локальный процесс', () => {
    expect(typeof new LocalExecutor().execStream).toBe('function');
  });

  /**
   * Граница, объявленная в `types.ts` и в `dumpDatabase`: guest-guard существует
   * ровно затем, чтобы ИНСПЕКТИРОВАТЬ каждую команду, и сквозной поток был бы
   * второй дверью мимо этой инспекции. Поэтому у него метода нет, а у
   * `dumpDatabase` остаётся буферный путь.
   */
  it('guest-guard — НЕ умеет, и это осознанная граница', () => {
    const guarded = new GuardedExecutor(new LocalExecutor());
    expect((guarded as { execStream?: unknown }).execStream).toBeUndefined();
  });
});
