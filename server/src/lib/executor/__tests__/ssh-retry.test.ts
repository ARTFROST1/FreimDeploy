import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, chmodSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SshExecutor } from '../ssh';

/**
 * SSH-transport retry (task П2) — only fileExists/readFile retry, and only
 * on transient transport failures. Exercised against a FAKE `ssh` binary
 * (PATH-stubbed, same technique as deploy-pipeline.e2e.test.ts's sudo/
 * systemctl stubs) rather than a real network target: the point is the
 * retry/backoff/exit-code bookkeeping in ssh.ts, not the OpenSSH client.
 *
 * The stub increments a counter file on every invocation and fails with a
 * transient-shaped message for the first N calls (env-controlled), so each
 * test can assert exactly how many attempts ssh.ts actually made.
 */

let stubDir: string;
let savedPath: string;
let counterFile: string;

beforeAll(() => {
  const base = mkdtempSync(join(tmpdir(), 'fd-ssh-retry-'));
  stubDir = join(base, 'bin');
  mkdirSync(stubDir, { recursive: true });
  counterFile = join(base, 'calls');

  const sshStub = join(stubDir, 'ssh');
  writeFileSync(
    sshStub,
    `#!/bin/bash
n=0
[ -f "$FD_SSH_STUB_COUNTER" ] && n=$(cat "$FD_SSH_STUB_COUNTER")
n=$((n+1))
echo "$n" > "$FD_SSH_STUB_COUNTER"
if [ -n "\${FD_SSH_STUB_HANG:-}" ]; then
  # Молчит дольше любого таймаута теста — так выглядит оборванная связь.
  sleep 30
  exit 0
fi
if [ "$n" -le "\${FD_SSH_STUB_FAIL_TIMES:-0}" ]; then
  echo "\${FD_SSH_STUB_FAIL_MSG:-kex_exchange_identification: read: Connection reset by peer}" >&2
  exit 255
fi
echo "stub-ok"
exit 0
`,
  );
  chmodSync(sshStub, 0o755);

  savedPath = process.env.PATH!;
  process.env.PATH = `${stubDir}:${savedPath}`;
  // Fast, deterministic backoff instead of real seconds.
  process.env.FD_SSH_RETRY_BASE_MS = '5';
  process.env.FD_SSH_RETRY_MAX_MS = '20';
});

afterAll(() => {
  process.env.PATH = savedPath;
  delete process.env.FD_SSH_RETRY_BASE_MS;
  delete process.env.FD_SSH_RETRY_MAX_MS;
  rmSync(join(stubDir, '..'), { recursive: true, force: true });
});

beforeEach(() => {
  writeFileSync(counterFile, '0');
  process.env.FD_SSH_STUB_COUNTER = counterFile;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  delete process.env.FD_SSH_STUB_FAIL_TIMES;
  delete process.env.FD_SSH_STUB_FAIL_MSG;
  vi.restoreAllMocks();
});

function callCount(): number {
  return Number(readFileSync(counterFile, 'utf8').trim());
}

function ssh(): SshExecutor {
  return new SshExecutor({
    host: '127.0.0.1',
    port: 22,
    user: 'deploy',
    privateKeyPath: '/dev/null',
    knownHostsPath: '/dev/null',
  });
}

describe('SshExecutor transient-failure retry (fileExists/readFile only)', () => {
  it('fileExists retries a transient failure and succeeds once the connection recovers', async () => {
    process.env.FD_SSH_STUB_FAIL_TIMES = '2';
    // fileExists uses allowNonZero — a resolved exit 255 must ALSO be
    // recognised as a retry candidate, not just a caught rejection (the
    // flag exists precisely to turn "test -e" exit 1 into a plain boolean).
    const result = await ssh().fileExists('/some/path');
    expect(result).toBe(true); // stub's success branch: `test -e` never actually runs
    expect(callCount()).toBe(3); // 2 failures + 1 success
  });

  it('readFile retries a transient failure and succeeds once the connection recovers', async () => {
    process.env.FD_SSH_STUB_FAIL_TIMES = '1';
    const out = await ssh().readFile('/some/path');
    expect(out.trim()).toBe('stub-ok');
    expect(callCount()).toBe(2);
  });

  it('gives up after CONNECT_MAX_ATTEMPTS (3) and surfaces the last error', async () => {
    process.env.FD_SSH_STUB_FAIL_TIMES = '99'; // never recovers
    await expect(ssh().readFile('/some/path')).rejects.toThrow(/exit 255|Command failed/);
    expect(callCount()).toBe(3); // exactly 3 attempts, not more
  });

  // fileExists uses allowNonZero, so it never THROWS — that flag's whole job
  // is turning a nonzero exit into a plain boolean instead of an exception.
  // After exhausting the retry window it degrades to the same "resolve
  // false" contract it already had with zero retries: unchanged, not a
  // regression, and still not a silent total failure in practice — the next
  // executor call on the same connection (e.g. git clone) is NOT retryable
  // and surfaces the real connection error loudly.
  it('fileExists resolves false (never throws) once retries are exhausted', async () => {
    process.env.FD_SSH_STUB_FAIL_TIMES = '99';
    const result = await ssh().fileExists('/some/path');
    expect(result).toBe(false);
    expect(callCount()).toBe(3);
  });

  it('does not retry a non-transient failure (e.g. Host key verification failed)', async () => {
    process.env.FD_SSH_STUB_FAIL_TIMES = '99';
    process.env.FD_SSH_STUB_FAIL_MSG = 'Host key verification failed.';
    await expect(ssh().readFile('/some/path')).rejects.toThrow();
    expect(callCount()).toBe(1); // one attempt, no retry — auth/host-key issues do not self-heal
  });

  it('does NOT retry exec() — commands are not idempotent', async () => {
    process.env.FD_SSH_STUB_FAIL_TIMES = '99';
    await expect(ssh().exec('true', [])).rejects.toThrow();
    expect(callCount()).toBe(1);
  });

  it('does NOT retry execShell() — commands are not idempotent', async () => {
    process.env.FD_SSH_STUB_FAIL_TIMES = '99';
    await expect(ssh().execShell('true')).rejects.toThrow();
    expect(callCount()).toBe(1);
  });

  it('succeeds on the first attempt with no retry bookkeeping when the connection is healthy', async () => {
    const result = await ssh().fileExists('/some/path');
    expect(result).toBe(true);
    expect(callCount()).toBe(1);
    expect(console.warn).not.toHaveBeenCalled();
  });
});

/**
 * Гонка «наш таймаут против keepalive ssh» (живой отказ 2026-09-04).
 *
 * У исполнителя есть ретрай на обрывы, и «timeout, server not responding» —
 * то самое сообщение, которое ssh печатает, когда keepalive сдался, — в его
 * списке. Но пока ssh замечал обрыв за 60 с (`ServerAliveInterval=20` без
 * `ServerAliveCountMax`, умолчание 3), а самая длинная наша команда ждала
 * 45 с, первым всегда срабатывал НАШ таймаут. Его текст в список не входит,
 * поэтому ретрай не включался ни разу, а владелец видел стену ssh-опций.
 *
 * Проверяется не поведение OpenSSH, а НАШ контракт: окно keepalive обязано
 * закрываться раньше самого длинного нашего таймаута.
 */
describe('окно keepalive закрывается раньше нашего таймаута', () => {
  it('ssh получает ServerAliveInterval и ServerAliveCountMax, и их произведение < 45 с', () => {
    const src = readFileSync(join(import.meta.dirname, '..', 'ssh.ts'), 'utf8');

    const interval = /const ALIVE_INTERVAL = '(\d+)'/.exec(src)?.[1];
    const countMax = /const ALIVE_COUNT_MAX = '(\d+)'/.exec(src)?.[1];
    expect(interval, 'ALIVE_INTERVAL должен быть объявлен литералом').toBeDefined();
    expect(countMax, 'ALIVE_COUNT_MAX должен быть объявлен литералом').toBeDefined();

    // 45 000 мс — таймаут скана сервера (server-scanner.ts), самый длинный из
    // наших. Запас нужен, иначе гонка возвращается.
    const windowSec = Number(interval) * Number(countMax);
    expect(windowSec).toBeLessThan(45);
    expect(windowSec).toBeGreaterThanOrEqual(20); // не рвать связь от одного потерянного пакета

    // Обе опции обязаны реально уезжать в argv: объявить константу и забыть
    // её подставить — ровно та ошибка, что была до этой правки.
    expect(src).toContain('`ServerAliveInterval=${ALIVE_INTERVAL}`');
    expect(src).toContain('`ServerAliveCountMax=${ALIVE_COUNT_MAX}`');
  });

  it('сообщение, которым ssh сдаётся по keepalive, считается временным', () => {
    // Иначе всё вышенаписанное бессмысленно: ретрая всё равно не будет.
    const src = readFileSync(join(import.meta.dirname, '..', 'ssh.ts'), 'utf8');
    expect(src).toContain("'timeout, server not responding'");
  });
});

/**
 * PLT-F24: отказ транспорта печатался дампом ssh-команды. Владелец увидел это
 * 2026-09-04 на странице проекта — сорок строк опций вместо одной фразы, из
 * которых не следует ни что случилось, ни что делать.
 */
describe('отказ транспорта объясняется словами, команда — в подробностях', () => {
  afterEach(() => {
    delete process.env.FD_SSH_STUB_HANG;
  });

  function hangingExecutor() {
    process.env.FD_SSH_STUB_HANG = '1';
    return new SshExecutor({
      host: '203.0.113.10',
      port: 22,
      user: 'frostdeploy',
      privateKeyPath: '/dev/null',
      knownHostsPath: '/dev/null',
    });
  }

  it('таймаут называет хост и что проверить', async () => {
    // Учётка в адресе остаётся намеренно: «frostdeploy@…» отвечает на
    // следующий вопрос владельца — под кем панель ходит на сервер.
    await expect(hangingExecutor().exec('true', [], { timeout: 300 })).rejects.toThrow(
      /Сервер frostdeploy@203\.0\.113\.10 не ответил вовремя/,
    );
  });

  it('в подробностях остаётся исходная команда — для разбора', async () => {
    const err = await hangingExecutor()
      .exec('true', [], { timeout: 300 })
      .catch((e: Error) => e);
    expect((err as Error).message).toContain('Подробности:');
    expect((err as Error).message).toContain('Command timed out');
  });

  it('отказ по ключу объясняется отдельно от обрыва связи', async () => {
    // Разные причины требуют разных действий: переподключить сервер против
    // «подождать и повторить». Общий текст стирал бы эту разницу.
    process.env.FD_SSH_STUB_FAIL_TIMES = '99';
    process.env.FD_SSH_STUB_FAIL_MSG = 'Permission denied (publickey).';
    const exec = new SshExecutor({
      host: '203.0.113.10',
      port: 22,
      user: 'frostdeploy',
      privateKeyPath: '/dev/null',
      knownHostsPath: '/dev/null',
    });

    const err = await exec.exec('true', []).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/отклонил ключ панели/);
    delete process.env.FD_SSH_STUB_FAIL_TIMES;
    delete process.env.FD_SSH_STUB_FAIL_MSG;
  });
});
