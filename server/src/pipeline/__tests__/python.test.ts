// python.test.ts — executor мокается (проверяем существование файлов через fileExists)
import { describe, it, expect } from 'vitest';
import { detectPythonInstall, pythonCacheEnv, assertVenvSupport } from '../python.js';

function fakeExecutor(present: Set<string>) {
  return {
    target: 'test',
    fileExists: async (path: string) => present.has(path),
  } as any;
}

describe('detectPythonInstall', () => {
  it('detects uv from uv.lock', async () => {
    const p = await detectPythonInstall(fakeExecutor(new Set(['/app/uv.lock'])), '/app', 'auto');
    expect(p.pm).toBe('uv');
    expect(p.installCmd).toContain('uv sync');
  });

  it('detects poetry from poetry.lock', async () => {
    const p = await detectPythonInstall(
      fakeExecutor(new Set(['/app/poetry.lock'])),
      '/app',
      'auto',
    );
    expect(p.pm).toBe('poetry');
    expect(p.installCmd).toContain('poetry install');
  });

  it('falls back to pip+venv from requirements.txt', async () => {
    const p = await detectPythonInstall(
      fakeExecutor(new Set(['/app/requirements.txt'])),
      '/app',
      'auto',
    );
    expect(p.pm).toBe('pip');
    expect(p.installCmd).toContain('python3 -m venv .venv');
    expect(p.installCmd).toContain('.venv/bin/pip install -r requirements.txt');
  });

  it('returns none when nothing found', async () => {
    const p = await detectPythonInstall(fakeExecutor(new Set()), '/app', 'auto');
    expect(p.pm).toBe('none');
    expect(p.installCmd).toBeNull();
  });

  it('honours explicit prefer=pip even with uv.lock', async () => {
    const p = await detectPythonInstall(
      fakeExecutor(new Set(['/app/uv.lock', '/app/requirements.txt'])),
      '/app',
      'pip',
    );
    expect(p.pm).toBe('pip');
  });

  it('prefer=none returns none without executor calls', async () => {
    let executorCalled = false;
    const executor = {
      target: 'test',
      fileExists: async () => {
        executorCalled = true;
        return false;
      },
    } as any;
    const p = await detectPythonInstall(executor, '/app', 'none');
    expect(p.pm).toBe('none');
    expect(p.installCmd).toBeNull();
    expect(executorCalled).toBe(false);
  });

  it('auto priority: uv wins over poetry when both exist', async () => {
    const p = await detectPythonInstall(
      fakeExecutor(new Set(['/app/uv.lock', '/app/poetry.lock'])),
      '/app',
      'auto',
    );
    expect(p.pm).toBe('uv');
    expect(p.installCmd).toContain('uv sync');
  });
});

describe('assertVenvSupport', () => {
  function fakeShellExecutor(exitCode: number, seen: string[] = []) {
    return {
      target: 'test',
      execShell: async (script: string) => {
        seen.push(script);
        return { stdout: '', stderr: '', exitCode };
      },
    } as any;
  }

  it('resolves silently when ensurepip is present', async () => {
    const seen: string[] = [];
    await assertVenvSupport(fakeShellExecutor(0, seen));
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain('python3 -Im ensurepip --version');
  });

  it('throws the platform-level apt hint when ensurepip is missing', async () => {
    await expect(assertVenvSupport(fakeShellExecutor(1))).rejects.toThrow(
      /apt install python3-venv python3-pip/,
    );
  });

  it('names python3 itself when the interpreter is missing (exit 127)', async () => {
    await expect(assertVenvSupport(fakeShellExecutor(127))).rejects.toThrow(
      /apt install python3 python3-venv python3-pip/,
    );
  });

  it('probe must not reject on non-zero exit (allowNonZero)', async () => {
    let opts: any;
    const executor = {
      target: 'test',
      execShell: async (_s: string, o: any) => {
        opts = o;
        return { stdout: '', stderr: '', exitCode: 0 };
      },
    } as any;
    await assertVenvSupport(executor);
    expect(opts?.allowNonZero).toBe(true);
  });
});

describe('pythonCacheEnv', () => {
  it('cache env points at shared', () => {
    const e = pythonCacheEnv('/srv/x/shared');
    expect(e.PIP_CACHE_DIR).toBe('/srv/x/shared/.cache/pip');
    expect(e.UV_CACHE_DIR).toBe('/srv/x/shared/.cache/uv');
    expect(e.POETRY_CACHE_DIR).toBe('/srv/x/shared/.cache/poetry');
  });
});
