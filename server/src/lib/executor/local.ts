import { promises as fs } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname } from 'node:path';
import type { Executor, ExecOpts, ExecResult, ExecStream } from './types';
import { spawnCollect, spawnStream } from './spawn';

export class LocalExecutor implements Executor {
  readonly target = 'local';

  exec(cmd: string, args: string[], opts?: ExecOpts): Promise<ExecResult> {
    return spawnCollect(cmd, args, opts);
  }

  /**
   * §3.20. The same spawn, minus the decoding and the accumulation: the child's
   * own stdout pipe goes to the caller, so a 4 GB dump costs the panel a socket
   * buffer instead of 4 GB of heap.
   */
  execStream(cmd: string, args: string[], opts?: ExecOpts): ExecStream {
    return spawnStream(cmd, args, opts);
  }

  execShell(script: string, opts?: ExecOpts): Promise<ExecResult> {
    return spawnCollect('bash', ['-c', script], opts);
  }

  async writeFile(path: string, content: string, opts?: { mode?: number }): Promise<void> {
    await fs.mkdir(dirname(path), { recursive: true });
    const mode = opts?.mode ?? 0o644;
    const tmp = `${path}.tmp.${randomBytes(12).toString('hex')}`;
    try {
      // `wx` makes a planted symlink/file a hard failure. rename replaces a
      // destination symlink itself rather than following it, so secrets never
      // pass through an attacker-selected inode.
      await fs.writeFile(tmp, content, { mode, flag: 'wx' });
      await fs.chmod(tmp, mode);
      await fs.rename(tmp, path);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }

  readFile(path: string): Promise<string> {
    return fs.readFile(path, 'utf8');
  }

  async fileExists(path: string): Promise<boolean> {
    try {
      await fs.access(path);
      return true;
    } catch {
      return false;
    }
  }
}
