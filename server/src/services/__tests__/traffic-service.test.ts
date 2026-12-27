import { describe, it, expect, vi, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import type { DbClient } from '@fd/db';
import type { Executor } from '../../lib/executor/index.js';

/**
 * Review fix-wave 1, F-11: "skips stopped projects" used to only assert
 * "did not throw" — a real test-theater failure, since the whole point of
 * the guard is that the STOPPED project's domain is never even looked at.
 * A single spy shared by every local-server executor in this file's
 * `runTrafficScheduleTick` tests, so a test can assert exactly which paths
 * `tail` was asked to read. Real (non-local) servers still go through the
 * ACTUAL getExecutor/SSH path — needed by the "bad-srv" test below, which
 * relies on a real SSH-key-missing failure.
 */
const trackedExec = vi.fn(async (_cmd: string, args: readonly string[]) => ({
  stdout: '',
  stderr: `tail: cannot open '${args[args.length - 1]}' for reading: No such file or directory`,
  exitCode: 1,
}));

vi.mock('../../lib/executor/index.js', async () => {
  const actual = await vi.importActual<typeof import('../../lib/executor/index.js')>(
    '../../lib/executor/index.js',
  );
  return {
    ...actual,
    getExecutor: async (
      server: { isLocal?: boolean },
      resolvePrivateKey: Parameters<typeof actual.getExecutor>[1],
    ) => {
      if (server.isLocal) {
        return {
          target: 'fake-local',
          exec: trackedExec,
          execShell: vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 })),
          writeFile: vi.fn(async () => {}),
          readFile: vi.fn(async () => ''),
          fileExists: vi.fn(async () => true),
        };
      }
      return actual.getExecutor(server as never, resolvePrivateKey);
    },
  };
});

import {
  parseAccessLogLines,
  parseAccessLogEntries,
  bucketEntriesByUtcDay,
  accessLogPath,
  readAccessLogTail,
  aggregateProjectTraffic,
  getProjectTrafficStats,
  runTrafficScheduleTick,
  pruneOldTrafficStats,
  TRAFFIC_STATS_RETENTION_DAYS,
} from '../traffic-service.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

function seedServer(
  db: DbClient,
  id: string,
  opts: {
    isLocal?: boolean;
    profile?: 'owner' | 'guest';
    status?: 'provisioning' | 'online' | 'unreachable' | 'disabled';
  } = {},
): void {
  db.insert(schema.servers)
    .values({
      id,
      name: id,
      host: '203.0.113.10',
      isLocal: opts.isLocal ?? false,
      profile: opts.profile ?? 'owner',
      status: opts.status ?? 'online',
      sshKeyId: null,
    })
    .run();
}

function seedProject(
  db: DbClient,
  id: string,
  serverId: string,
  opts: { status?: 'created' | 'active' | 'stopped'; domain?: string } = {},
): void {
  db.insert(schema.projects)
    .values({
      id,
      name: id,
      serverId,
      repoUrl: 'https://github.com/x/y',
      kind: 'static',
      baseDir: `/srv/frostdeploy/${id}`,
      serviceName: `fd-${id}`,
      status: opts.status ?? 'active',
      domain: opts.domain,
    })
    .run();
}

const ndjson = (...lines: unknown[]) => lines.map((l) => JSON.stringify(l));

describe('parseAccessLogLines', () => {
  it('counts requests, sums bytes, buckets status classes, ranks top paths', () => {
    const lines = ndjson(
      { ts: 1, status: 200, size: 100, request: { uri: '/' } },
      { ts: 2, status: 200, size: 200, request: { uri: '/' } },
      { ts: 3, status: 404, size: 50, request: { uri: '/missing' } },
      { ts: 4, status: 301, size: 0, request: { uri: '/old' } },
      { ts: 5, status: 500, size: 10, request: { uri: '/' } },
    );

    const result = parseAccessLogLines(lines);

    expect(result.requests).toBe(5);
    expect(result.bytes).toBe(360);
    expect(result.statuses).toEqual({ '2xx': 2, '3xx': 1, '4xx': 1, '5xx': 1 });
    expect(result.topPaths[0]).toEqual({ path: '/', count: 3 });
  });

  it('strips the query string when ranking paths', () => {
    const lines = ndjson(
      { status: 200, size: 1, request: { uri: '/search?q=a' } },
      { status: 200, size: 1, request: { uri: '/search?q=b' } },
    );

    const result = parseAccessLogLines(lines);

    expect(result.topPaths).toEqual([{ path: '/search', count: 2 }]);
  });

  it('caps topPaths at 5, sorted by count descending', () => {
    const lines = ['/a', '/a', '/a', '/b', '/b', '/c', '/d', '/e', '/f'].map((path) =>
      JSON.stringify({ status: 200, size: 1, request: { uri: path } }),
    );

    const result = parseAccessLogLines(lines);

    expect(result.topPaths).toHaveLength(5);
    expect(result.topPaths[0]).toEqual({ path: '/a', count: 3 });
    expect(result.topPaths[1]).toEqual({ path: '/b', count: 2 });
  });

  it('drops malformed JSON lines silently — a tail read can start mid-record', () => {
    const lines = [
      '"uri":"/broken-tail-fragment"}',
      JSON.stringify({ status: 200, size: 42, request: { uri: '/ok' } }),
      '',
      '   ',
      '{not even json',
    ];

    const result = parseAccessLogLines(lines);

    expect(result.requests).toBe(1);
    expect(result.bytes).toBe(42);
  });

  it('ignores a status field outside 1xx-5xx and a missing status', () => {
    const lines = ndjson(
      { status: 999, size: 1, request: { uri: '/x' } },
      { size: 1, request: { uri: '/y' } },
    );

    const result = parseAccessLogLines(lines);

    expect(result.requests).toBe(2);
    expect(result.statuses).toEqual({});
  });

  it('returns zeroed output for an empty log', () => {
    expect(parseAccessLogLines([])).toEqual({
      requests: 0,
      bytes: 0,
      statuses: {},
      topPaths: [],
    });
  });
});

describe('parseAccessLogEntries + bucketEntriesByUtcDay', () => {
  it('groups entries by the UTC calendar day of their own ts field', () => {
    const day1 = Date.parse('2026-08-24T10:00:00Z') / 1000;
    const day2 = Date.parse('2026-08-25T01:00:00Z') / 1000;
    const lines = [
      JSON.stringify({ ts: day1, status: 200 }),
      JSON.stringify({ ts: day1 + 100, status: 200 }),
      JSON.stringify({ ts: day2, status: 200 }),
    ];

    const buckets = bucketEntriesByUtcDay(parseAccessLogEntries(lines));

    expect([...buckets.keys()]).toEqual(['2026-08-24', '2026-08-25']);
    expect(buckets.get('2026-08-24')).toHaveLength(2);
    expect(buckets.get('2026-08-25')).toHaveLength(1);
  });

  it('drops entries with no usable ts, without throwing', () => {
    const lines = ['not json', JSON.stringify({ status: 200 }), JSON.stringify({ ts: 'nope' })];

    expect(bucketEntriesByUtcDay(parseAccessLogEntries(lines)).size).toBe(0);
  });

  it('parseAccessLogEntries drops malformed lines and keeps the rest', () => {
    const entries = parseAccessLogEntries([
      '"uri":"/broken-tail-fragment"}',
      JSON.stringify({ ts: 1, status: 200 }),
      '',
      '   ',
      '{not even json',
    ]);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.status).toBe(200);
  });

  /**
   * §3.5: суточный хвост — до 5 МБ НА ДОМЕН, и раньше он разбирался ДВАЖДЫ:
   * один `JSON.parse` в раскладке по дням, второй — в агрегации. Сегодня это
   * приемлемо и не является багом; не масштабируется — проект с несколькими
   * доменами платит вдвое на каждом тике за то, чего можно не платить.
   *
   * Тест считает вызовы `JSON.parse` на НАСТОЯЩЕМ горячем пути, а не на
   * пересказе: одна строка лога — ровно один разбор.
   */
  it('горячий путь разбирает каждую строку РОВНО один раз', async () => {
    const db = makeDb();
    seedServer(db, 'srv', { isLocal: true });
    seedProject(db, 'proj', 'srv');

    const day = Date.parse('2026-08-24T12:00:00Z') / 1000;
    const lines = Array.from({ length: 20 }, (_, i) =>
      JSON.stringify({ ts: day + i, status: 200, size: 1, request: { uri: '/' } }),
    );
    const executor = fakeExecutor({
      exec: vi.fn(async () => ({ stdout: lines.join('\n'), stderr: '', exitCode: 0 })),
    });

    const parseSpy = vi.spyOn(JSON, 'parse');
    try {
      await aggregateProjectTraffic(db, executor, 'proj', ['a.example', 'b.example']);
      // Два домена по 20 строк. Любой лишний проход удвоил бы это число.
      expect(parseSpy).toHaveBeenCalledTimes(40);
    } finally {
      parseSpy.mockRestore();
    }
  });
});

describe('accessLogPath', () => {
  it('matches the path caddy-config.ts renders (same sanitizeDomain, /var/log/caddy — review fix-wave 1, C1/C2)', () => {
    expect(accessLogPath('example.com')).toBe('/var/log/caddy/access-example-com.log');
  });
});

function fakeExecutor(overrides: Partial<Executor> = {}): Executor {
  return {
    target: 'fake',
    exec: vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 })),
    execShell: vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 })),
    writeFile: vi.fn(async () => {}),
    readFile: vi.fn(async () => ''),
    fileExists: vi.fn(async () => true),
    ...overrides,
  };
}

describe('readAccessLogTail', () => {
  it('splits stdout into lines on a successful tail', async () => {
    const executor = fakeExecutor({
      exec: vi.fn(async () => ({ stdout: 'line1\nline2\nline3', stderr: '', exitCode: 0 })),
    });

    const lines = await readAccessLogTail(executor, 'example.com');

    expect(lines).toEqual(['line1', 'line2', 'line3']);
    expect(executor.exec).toHaveBeenCalledWith(
      'tail',
      ['-c', '5000000', '/var/log/caddy/access-example-com.log'],
      expect.objectContaining({ allowNonZero: true }),
    );
  });

  it('returns [] when the file does not exist yet (non-zero exit) and does NOT warn', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const executor = fakeExecutor({
      exec: vi.fn(async () => ({
        stdout: '',
        stderr:
          "tail: cannot open '/var/log/caddy/access-fresh-example.log' for reading: No such file or directory",
        exitCode: 1,
      })),
    });

    expect(await readAccessLogTail(executor, 'fresh.example')).toEqual([]);
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  // Review fix-wave 1, I2: the log file is mode 0640 — a reading process
  // missing from the `caddy` group gets a real, silent failure (EACCES) that
  // looks identical to "no traffic yet" unless something warns about it.
  it('warns when tail fails for any reason OTHER than a missing file (e.g. permission denied)', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const executor = fakeExecutor({
      exec: vi.fn(async () => ({
        stdout: '',
        stderr:
          "tail: cannot open '/var/log/caddy/access-locked-example.log' for reading: Permission denied",
        exitCode: 1,
      })),
    });

    expect(await readAccessLogTail(executor, 'locked.example')).toEqual([]);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0]![0]).toContain('locked-example.log');
    warnSpy.mockRestore();
  });

  it('warns rather than throwing when the executor itself rejects', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const executor = fakeExecutor({
      exec: vi.fn(async () => {
        throw new Error('ssh: connection refused');
      }),
    });

    expect(await readAccessLogTail(executor, 'down.example')).toEqual([]);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    warnSpy.mockRestore();
  });
});

describe('aggregateProjectTraffic + getProjectTrafficStats', () => {
  it('upserts one row per day, merging lines across every domain of the project', async () => {
    const db = makeDb();
    seedServer(db, 'srv', { isLocal: true });
    seedProject(db, 'proj', 'srv');

    const day = Date.parse('2026-08-24T12:00:00Z') / 1000;
    const domainALines = [
      JSON.stringify({ ts: day, status: 200, size: 100, request: { uri: '/' } }),
    ];
    const domainBLines = [
      JSON.stringify({ ts: day + 10, status: 404, size: 20, request: { uri: '/missing' } }),
    ];

    const executor = fakeExecutor({
      exec: vi.fn(async (_cmd, args) => {
        const path = args[args.length - 1] as string;
        if (path.includes('a-example')) {
          return { stdout: domainALines.join('\n'), stderr: '', exitCode: 0 };
        }
        if (path.includes('b-example')) {
          return { stdout: domainBLines.join('\n'), stderr: '', exitCode: 0 };
        }
        return { stdout: '', stderr: '', exitCode: 1 };
      }),
    });

    const upserted = await aggregateProjectTraffic(db, executor, 'proj', [
      'a.example',
      'b.example',
    ]);

    expect(upserted).toBe(1);

    const stats = getProjectTrafficStats(db, 'proj', 7, new Date('2026-08-24T23:00:00Z'));
    expect(stats).toHaveLength(1);
    expect(stats[0]!.day).toBe('2026-08-24');
    expect(stats[0]!.requests).toBe(2);
    expect(stats[0]!.bytesOut).toBe(120);
    expect(stats[0]!.status2xx).toBe(1);
    expect(stats[0]!.status4xx).toBe(1);
  });

  it('is idempotent: running twice with the same tail data does not duplicate the row', async () => {
    const db = makeDb();
    seedServer(db, 'srv', { isLocal: true });
    seedProject(db, 'proj', 'srv');

    const day = Date.parse('2026-08-24T12:00:00Z') / 1000;
    const line = JSON.stringify({ ts: day, status: 200, size: 5, request: { uri: '/' } });
    const executor = fakeExecutor({
      exec: vi.fn(async () => ({ stdout: line, stderr: '', exitCode: 0 })),
    });

    await aggregateProjectTraffic(db, executor, 'proj', ['a.example']);
    await aggregateProjectTraffic(db, executor, 'proj', ['a.example']);

    const stats = getProjectTrafficStats(db, 'proj', 7, new Date('2026-08-24T23:00:00Z'));
    expect(stats).toHaveLength(1);
    expect(stats[0]!.requests).toBe(1);
  });

  // Review fix-wave 1, I3: a later tick reading FEWER lines for "today" (the
  // bounded tail rolled past some of what an earlier tick saw — routine
  // after a deploy's startup catch-up tick) must never make the stored
  // count for that day go DOWN. max()-merge, not replace.
  it('never lowers a day’s counters when a later run sees less than an earlier run', async () => {
    const db = makeDb();
    seedServer(db, 'srv', { isLocal: true });
    seedProject(db, 'proj', 'srv');

    const day = Date.parse('2026-08-24T12:00:00Z') / 1000;
    const bigRead = [
      JSON.stringify({ ts: day, status: 200, size: 10, request: { uri: '/' } }),
      JSON.stringify({ ts: day + 1, status: 200, size: 10, request: { uri: '/' } }),
      JSON.stringify({ ts: day + 2, status: 404, size: 10, request: { uri: '/gone' } }),
    ];
    const smallRead = [
      JSON.stringify({ ts: day + 2, status: 404, size: 10, request: { uri: '/gone' } }),
    ];

    let call = 0;
    const executor = fakeExecutor({
      exec: vi.fn(async () => {
        call++;
        return { stdout: (call === 1 ? bigRead : smallRead).join('\n'), stderr: '', exitCode: 0 };
      }),
    });

    await aggregateProjectTraffic(db, executor, 'proj', ['a.example']); // sees 3 lines
    await aggregateProjectTraffic(db, executor, 'proj', ['a.example']); // sees only 1 line

    const stats = getProjectTrafficStats(db, 'proj', 7, new Date('2026-08-24T23:00:00Z'));
    expect(stats[0]!.requests).toBe(3); // NOT 1 — the smaller second read must not overwrite the bigger first one
    expect(stats[0]!.status2xx).toBe(2);
    expect(stats[0]!.status4xx).toBe(1);
  });

  it('per-path max-merges topPaths across runs instead of dropping paths the later run missed', async () => {
    const db = makeDb();
    seedServer(db, 'srv', { isLocal: true });
    seedProject(db, 'proj', 'srv');

    const day = Date.parse('2026-08-24T12:00:00Z') / 1000;
    const firstRead = [
      JSON.stringify({ ts: day, status: 200, size: 1, request: { uri: '/a' } }),
      JSON.stringify({ ts: day, status: 200, size: 1, request: { uri: '/a' } }),
      JSON.stringify({ ts: day, status: 200, size: 1, request: { uri: '/b' } }),
    ];
    // Second read only saw '/b', but three times — '/a' rolled out of the tail.
    const secondRead = [
      JSON.stringify({ ts: day, status: 200, size: 1, request: { uri: '/b' } }),
      JSON.stringify({ ts: day, status: 200, size: 1, request: { uri: '/b' } }),
      JSON.stringify({ ts: day, status: 200, size: 1, request: { uri: '/b' } }),
    ];

    let call = 0;
    const executor = fakeExecutor({
      exec: vi.fn(async () => {
        call++;
        return {
          stdout: (call === 1 ? firstRead : secondRead).join('\n'),
          stderr: '',
          exitCode: 0,
        };
      }),
    });

    await aggregateProjectTraffic(db, executor, 'proj', ['a.example']);
    await aggregateProjectTraffic(db, executor, 'proj', ['a.example']);

    const stats = getProjectTrafficStats(db, 'proj', 7, new Date('2026-08-24T23:00:00Z'));
    // '/a' (count 2 from the first run) must survive even though the second
    // run's topPaths no longer mentions it at all.
    expect(stats[0]!.topPaths).toContainEqual({ path: '/a', count: 2 });
    expect(stats[0]!.topPaths).toContainEqual({ path: '/b', count: 3 });
  });

  it('getProjectTrafficStats only returns rows within the requested window, oldest first', () => {
    const db = makeDb();
    seedServer(db, 'srv', { isLocal: true });
    seedProject(db, 'proj', 'srv');

    db.insert(schema.trafficStats)
      .values([
        { projectId: 'proj', day: '2026-08-10', requests: 1 },
        { projectId: 'proj', day: '2026-08-23', requests: 2 },
        { projectId: 'proj', day: '2026-08-24', requests: 3 },
      ])
      .run();

    const stats = getProjectTrafficStats(db, 'proj', 7, new Date('2026-08-24T12:00:00Z'));

    expect(stats.map((s) => s.day)).toEqual(['2026-08-23', '2026-08-24']);
  });

  it('round-trips topPaths through JSON', async () => {
    const db = makeDb();
    seedServer(db, 'srv', { isLocal: true });
    seedProject(db, 'proj', 'srv');

    const day = Date.parse('2026-08-24T12:00:00Z') / 1000;
    const lines = [
      JSON.stringify({ ts: day, status: 200, size: 1, request: { uri: '/a' } }),
      JSON.stringify({ ts: day, status: 200, size: 1, request: { uri: '/a' } }),
      JSON.stringify({ ts: day, status: 200, size: 1, request: { uri: '/b' } }),
    ];
    const executor = fakeExecutor({
      exec: vi.fn(async () => ({ stdout: lines.join('\n'), stderr: '', exitCode: 0 })),
    });

    await aggregateProjectTraffic(db, executor, 'proj', ['a.example']);

    const stats = getProjectTrafficStats(db, 'proj', 7, new Date('2026-08-24T23:00:00Z'));
    expect(stats[0]!.topPaths).toEqual([
      { path: '/a', count: 2 },
      { path: '/b', count: 1 },
    ]);
  });
});

describe('runTrafficScheduleTick', () => {
  // NOT `beforeEach(() => trackedExec.mockClear())` — `.mockClear()` returns
  // the mock itself, so that arrow's implicit return would hand vitest a
  // FUNCTION, which `beforeEach` then treats as a post-test cleanup hook and
  // invokes with zero arguments (a real trap here — cost an hour once).
  beforeEach(() => {
    trackedExec.mockClear();
  });

  function triedPaths(): string[] {
    return trackedExec.mock.calls.map((call) => call[1][call[1].length - 1] as string);
  }

  it('skips guest servers entirely', async () => {
    const db = makeDb();
    seedServer(db, 'guest-srv', { isLocal: true, profile: 'guest' });
    seedProject(db, 'proj', 'guest-srv', { domain: 'guest.example' });

    await runTrafficScheduleTick(db, async () => 'unused-key');

    // A guest server is local in this fixture too (isLocal: true), so if the
    // scheduler reached getExecutor at all, trackedExec would have fired.
    expect(trackedExec).not.toHaveBeenCalled();
  });

  it('skips disabled servers entirely (F-7)', async () => {
    const db = makeDb();
    seedServer(db, 'disabled-srv', { isLocal: true, profile: 'owner', status: 'disabled' });
    seedProject(db, 'proj', 'disabled-srv', { domain: 'disabled.example' });

    await runTrafficScheduleTick(db, async () => 'unused-key');

    expect(trackedExec).not.toHaveBeenCalled();
  });

  // F-11 (review fix-wave 1): the old version of this test only asserted
  // "did not throw" — real test theater, since the entire point of the
  // `ne(projects.status, 'stopped')` filter is that the stopped project's
  // domain is never looked at. This asserts the actual paths `tail` was run
  // against: the active project's domain must appear, the stopped one must
  // not.
  it('skips stopped projects and aggregates active ones on an owner server', async () => {
    const db = makeDb();
    seedServer(db, 'srv', { isLocal: true, profile: 'owner' });
    seedProject(db, 'active-proj', 'srv', { domain: 'active.example' });
    seedProject(db, 'stopped-proj', 'srv', { status: 'stopped', domain: 'stopped.example' });

    await runTrafficScheduleTick(db, async () => 'unused-key');

    const paths = triedPaths();
    expect(paths.some((p) => p.includes('active-example'))).toBe(true);
    expect(paths.some((p) => p.includes('stopped-example'))).toBe(false);
  });

  it('one server failing to produce an executor does not stop the rest', async () => {
    const db = makeDb();
    seedServer(db, 'bad-srv', { isLocal: false, profile: 'owner' }); // no sshKeyId → getSshTarget throws
    seedServer(db, 'ok-srv', { isLocal: true, profile: 'owner' });
    seedProject(db, 'proj', 'ok-srv', { domain: 'ok.example' });

    await expect(runTrafficScheduleTick(db, async () => 'unused-key')).resolves.toBeUndefined();

    // The failing server must not have stopped the OK one from being tried.
    expect(triedPaths().some((p) => p.includes('ok-example'))).toBe(true);
  });
});

describe('pruneOldTrafficStats (F-14, review fix-wave 1)', () => {
  it('deletes rows older than the retention window and keeps the rest', () => {
    const db = makeDb();
    seedServer(db, 'srv', { isLocal: true });
    seedProject(db, 'proj', 'srv');

    const now = Date.parse('2026-08-24T00:00:00Z');
    const oldDay = new Date(now - (TRAFFIC_STATS_RETENTION_DAYS + 1) * 86_400_000)
      .toISOString()
      .slice(0, 10);
    const recentDay = new Date(now - (TRAFFIC_STATS_RETENTION_DAYS - 1) * 86_400_000)
      .toISOString()
      .slice(0, 10);

    db.insert(schema.trafficStats)
      .values([
        { projectId: 'proj', day: oldDay, requests: 1 },
        { projectId: 'proj', day: recentDay, requests: 2 },
      ])
      .run();

    const removed = pruneOldTrafficStats(db, now);

    expect(removed).toBe(1);
    const remaining = db.select().from(schema.trafficStats).all();
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.day).toBe(recentDay);
  });

  it('removes nothing when every row is within the window', () => {
    const db = makeDb();
    seedServer(db, 'srv', { isLocal: true });
    seedProject(db, 'proj', 'srv');

    db.insert(schema.trafficStats).values({ projectId: 'proj', day: '2026-08-24' }).run();

    expect(pruneOldTrafficStats(db, Date.parse('2026-08-24T00:00:00Z'))).toBe(0);
  });
});
