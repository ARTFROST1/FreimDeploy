import { describe, it, expect } from 'vitest';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promises as fs } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { spawnCollect } from '../spawn';

/**
 * AbortSignal support in spawnCollect — Task 2 of deploy-cancel.
 *
 * Reuses the SAME kill mechanism as the existing timeout path (see the
 * :85-160 comments in spawn.ts): `process.kill(-pid, 'SIGKILL')` on the
 * detached process group, so descendants die too, not just the direct
 * child. These tests exist to prove abort gets that same guarantee.
 *
 * `process.kill(-pgid, 0)` (signal 0) is the standard way to probe whether
 * ANY process in a group is still alive without actually signalling it — it
 * throws ESRCH once the group is gone. Using it here (rather than `ps`
 * output) keeps the check exact and avoids shelling out.
 *
 * Note: in principle the OS could recycle `pgid` between capture and the
 * final check, making this probe a false positive (group "alive" because an
 * unrelated later process reused the id). The tight polling window below —
 * we check within milliseconds of the abort, on a pgid captured moments
 * earlier in the same test — makes that vanishingly unlikely in practice.
 */
function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Polls `predicate` on a short tick instead of a single fixed sleep — a
 * loaded CI runner can blow past a flat 300ms wait either way (too slow to
 * observe the process having started, or too fast to observe it having
 * died), which is exactly the kind of flake a fixed sleep bakes in.
 */
async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
  intervalMs = 20,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

describe('spawnCollect abort', () => {
  it('rejects quickly when aborted mid-run', async () => {
    const controller = new AbortController();
    const started = Date.now();

    const promise = spawnCollect('sleep', ['30'], { signal: controller.signal });
    setTimeout(() => controller.abort(), 100);

    await expect(promise).rejects.toThrow(/aborted/i);
    // Generous ceiling: the point is "does not wait for `sleep 30`".
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('kills the whole process group, not just the direct child', async () => {
    const controller = new AbortController();
    let pgid = 0;

    // Direct child is `bash`; it forks two grandchildren via `&`. Only a
    // group-wide kill (not `child.kill()`) reaches the grandchildren — that
    // was exactly the C-4 timeout bug this reuses the fix for.
    const promise = spawnCollect('bash', ['-c', 'echo $$; sleep 91827 & sleep 91827 & wait'], {
      signal: controller.signal,
      onLog: (line) => {
        if (!pgid) {
          const n = Number(line.trim());
          if (Number.isInteger(n) && n > 0) pgid = n;
        }
      },
    });

    // Wait for the pgid line and for the grandchildren to actually fork,
    // instead of betting on a fixed sleep.
    const forkedAndAlive = await waitUntil(() => pgid > 0 && groupAlive(pgid), 2000);
    expect(forkedAndAlive).toBe(true);

    controller.abort();
    await expect(promise).rejects.toThrow(/aborted/i);

    // Poll until the group actually stops answering kill(-pgid, 0) — an
    // unreaped zombie still answers it, so this isn't instant, but it's
    // exact: no survivor can hide behind a fixed sleep being too short.
    // 10s deadline, not 2s: under full-suite parallel load the kernel can
    // take seconds to reap the group, and the poll exits the moment it does
    // — a generous deadline costs nothing on the happy path.
    const died = await waitUntil(() => !groupAlive(pgid), 10_000);
    expect(died).toBe(true);
    // 15s budget, not vitest's default 5s: this test's OWN deadlines already
    // add up to 12s (2s to observe the fork + the 10s reap poll above), so
    // under the default the poll could never run to completion — vitest killed
    // the test first, and the failure read as "group survived" when it was
    // really "we never waited". Only reached on the unhappy path; the poll
    // exits the moment the group is reaped.
  }, 15_000);

  it('rejects immediately without spawning when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    // A <200ms bound alone doesn't prove nothing was spawned — it would also
    // pass if the early-return were deleted and `touch` just happened to be
    // fast. Assert the observable effect instead: the file it would have
    // created must not exist.
    const tmpfile = join(
      tmpdir(),
      `frostdeploy-abort-preaborted-${randomBytes(4).toString('hex')}`,
    );

    const started = Date.now();
    await expect(spawnCollect('touch', [tmpfile], { signal: controller.signal })).rejects.toThrow(
      /aborted/i,
    );

    // No process should ever have been spawned, so this settles almost
    // instantly — nowhere close to how long spawning+running `touch` would take.
    expect(Date.now() - started).toBeLessThan(200);
    await expect(fs.access(tmpfile)).rejects.toThrow();
  });

  it('does not change timeout behavior when no signal is passed', async () => {
    await expect(spawnCollect('sleep', ['30'], { timeout: 200 })).rejects.toThrow(/timed out/i);
  });
});
