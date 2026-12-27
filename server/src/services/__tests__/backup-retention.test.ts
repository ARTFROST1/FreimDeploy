import { describe, it, expect } from 'vitest';
import {
  planForget,
  DEFAULT_RETENTION,
  type SnapshotMeta,
  type RetentionPolicy,
} from '../backup-retention.js';

/** Sort helper so assertions are independent of the (documented, but
 *  incidental) input-order preservation the implementation happens to use. */
function sortedIds(ids: string[]): string[] {
  return [...ids].sort();
}

function snap(
  id: string,
  time: string,
  opts: Partial<Pick<SnapshotMeta, 'predeploy' | 'ok'>> = {},
): SnapshotMeta {
  return { id, time, predeploy: opts.predeploy ?? false, ok: opts.ok ?? true };
}

describe('planForget — keepLast (BKP-F20, живой прогон 2026-08-17)', () => {
  const NOW = new Date('2026-08-17T21:00:00Z');

  /**
   * Точное воспроизведение живой потери: четыре снимка ОДНОГО дня, порча
   * данных между третьим и четвёртым. Дневной GFS-бакет держит только
   * новейший (уже порченый), «последний успешный» — его же. До keepLast
   * prune уничтожал ef7ad418 — последнюю целую копию — в день порчи.
   */
  it('внутридневная порча: новейшие N выживают, включая последний целый снимок', () => {
    const snapshots = [
      snap('good-0733', '2026-08-17T07:33:27Z'),
      snap('good-0810', '2026-08-17T08:10:37Z'),
      snap('good-0956', '2026-08-17T09:56:00Z'), // последний ЦЕЛЫЙ (= ef7ad418)
      snap('corrupted', '2026-08-17T12:21:43Z'), // порча уже внутри
    ];
    const { keep, forget } = planForget(snapshots, NOW);
    expect(keep).toContain('good-0956');
    expect(keep).toContain('corrupted');
    expect(keep).toContain('good-0810');
    expect(forget).toEqual(['good-0733']);
  });

  it('keepLast хранит новейшие даже с ok=false — недавнее важнее удачного', () => {
    const snapshots = [
      snap('old-ok', '2026-08-01T00:00:00Z'),
      snap('bad-new', '2026-08-17T12:00:00Z', { ok: false }),
    ];
    const { keep } = planForget(snapshots, NOW);
    expect(keep).toContain('bad-new');
    expect(keep).toContain('old-ok'); // last-success
  });

  it('keepLast: 0 полностью выключает правило (политика уважается)', () => {
    const zero: RetentionPolicy = {
      keepDaily: 1,
      keepMonthly: 0,
      keepYearly: 0,
      predeployKeepDays: 0,
      keepLast: 0,
    };
    const snapshots = [snap('a', '2026-08-17T07:00:00Z'), snap('b', '2026-08-17T12:00:00Z')];
    const { keep, forget } = planForget(snapshots, NOW, zero);
    expect(keep).toEqual(['b']); // дневной бакет + last-success, оба = b
    expect(forget).toEqual(['a']);
  });
});

describe('planForget', () => {
  it('returns empty keep/forget for an empty snapshot list', () => {
    expect(planForget([], new Date('2026-08-15T00:00:00Z'))).toEqual({ keep: [], forget: [] });
  });

  it('keeps the only snapshot (old, non-predeploy) via last-success even against a zeroed policy', () => {
    const now = new Date('2026-08-15T00:00:00Z');
    const zero: RetentionPolicy = {
      keepDaily: 0,
      keepMonthly: 0,
      keepYearly: 0,
      predeployKeepDays: 0,
      keepLast: 0,
    };
    const snapshots = [snap('old', '2020-01-01T00:00:00Z')];
    expect(planForget(snapshots, now, zero)).toEqual({ keep: ['old'], forget: [] });
  });

  it('last-success is kept despite a zeroed-out policy, even when it is the oldest snapshot present', () => {
    // The only ok=true snapshot is far in the past; a batch of NEWER
    // snapshots exist but all failed (ok=false), so GFS (ok-only pool) has
    // nothing to select from at all — and even if it did, keepDaily/monthly
    // /yearly are all 0 here. Rule 1 alone must still protect it.
    const now = new Date('2026-08-15T00:00:00Z');
    const zero: RetentionPolicy = {
      keepDaily: 0,
      keepMonthly: 0,
      keepYearly: 0,
      predeployKeepDays: 0,
      keepLast: 0,
    };
    const snapshots: SnapshotMeta[] = [
      snap('ancient-ok', '2020-01-01T00:00:00Z', { ok: true }),
      snap('recent-failed-1', '2026-08-10T00:00:00Z', { ok: false }),
      snap('recent-failed-2', '2026-08-01T00:00:00Z', { ok: false }),
    ];
    const result = planForget(snapshots, now, zero);
    expect(result.keep).toEqual(['ancient-ok']);
    expect(sortedIds(result.forget)).toEqual(['recent-failed-1', 'recent-failed-2']);
  });

  it('predeploy snapshot 15 days old is kept even with GFS budgets at zero', () => {
    const now = new Date('2026-08-15T00:00:00Z');
    const policy: RetentionPolicy = {
      keepDaily: 0,
      keepMonthly: 0,
      keepYearly: 0,
      predeployKeepDays: 21,
      keepLast: 0, // тесты GFS-семантики — keepLast проверяется своим блоком
    };
    const snapshots: SnapshotMeta[] = [
      snap('p15', '2026-07-31T00:00:00Z', { predeploy: true, ok: false }),
      snap('other', '2026-08-14T00:00:00Z', { predeploy: false, ok: true }),
      snap('stale', '2026-07-06T00:00:00Z', { predeploy: false, ok: true }),
    ];
    const result = planForget(snapshots, now, policy);
    expect(sortedIds(result.keep)).toEqual(['other', 'p15']);
    expect(result.forget).toEqual(['stale']);
  });

  it('predeploy snapshot 25 days old is forgotten when GFS does not otherwise cover it', () => {
    const now = new Date('2026-08-15T00:00:00Z');
    const policy: RetentionPolicy = {
      keepDaily: 0,
      keepMonthly: 0,
      keepYearly: 0,
      predeployKeepDays: 21,
      keepLast: 0, // тесты GFS-семантики — keepLast проверяется своим блоком
    };
    const snapshots: SnapshotMeta[] = [
      snap('p25', '2026-07-21T00:00:00Z', { predeploy: true, ok: false }),
      snap('other', '2026-08-14T00:00:00Z', { predeploy: false, ok: true }),
    ];
    const result = planForget(snapshots, now, policy);
    expect(result.keep).toEqual(['other']);
    expect(result.forget).toEqual(['p25']);
  });

  it('predeploy boundary at exactly predeployKeepDays is exclusive (forgotten), one ms younger is kept', () => {
    const now = new Date('2026-08-15T12:00:00.000Z');
    const policy: RetentionPolicy = {
      keepDaily: 0,
      keepMonthly: 0,
      keepYearly: 0,
      predeployKeepDays: 21,
      keepLast: 0, // тесты GFS-семантики — keepLast проверяется своим блоком
    };
    const exactlyAtCutoff = new Date(now.getTime() - 21 * 24 * 60 * 60 * 1000).toISOString();
    const justInsideCutoff = new Date(now.getTime() - 21 * 24 * 60 * 60 * 1000 + 1).toISOString();

    const snapshots: SnapshotMeta[] = [
      snap('exact', exactlyAtCutoff, { predeploy: true, ok: false }),
      snap('inside', justInsideCutoff, { predeploy: true, ok: false }),
    ];
    const result = planForget(snapshots, now, policy);
    expect(result.forget).toEqual(['exact']);
    expect(result.keep).toEqual(['inside']);
  });

  it('a snapshot that qualifies both via GFS and via predeploy protection is not duplicated in keep', () => {
    const now = new Date('2026-08-15T00:00:00Z');
    // Default policy: keepDaily 10 will pick up the single, most-recent
    // snapshot trivially (only one bucket exists); it is also predeploy and
    // 5 days old, well within the 21-day grace period.
    const snapshots: SnapshotMeta[] = [
      snap('both', '2026-08-10T00:00:00Z', { predeploy: true, ok: true }),
    ];
    const result = planForget(snapshots, now, DEFAULT_RETENTION);
    expect(result.keep).toEqual(['both']);
    expect(result.keep.filter((id) => id === 'both')).toHaveLength(1);
    expect(result.forget).toEqual([]);
  });

  it('дневной бакет схлопывает день до новейшего — но только ЗА ПРЕДЕЛАМИ keepLast', () => {
    // До BKP-F20 этот тест требовал keep=['evening'] при ДЕФОЛТНОЙ политике —
    // то есть документировал ровно то схлопывание, которое на живом хосте
    // уничтожило последний целый снимок в день порчи. GFS-поведение осталось,
    // но проверяется изолированно (keepLast: 0); при дефолтной политике те же
    // три снимка защищены правилом «новейшие N неприкосновенны».
    const now = new Date('2026-08-15T00:00:00Z');
    const snapshots: SnapshotMeta[] = [
      snap('morning', '2026-08-10T01:00:00Z'),
      snap('noon', '2026-08-10T12:00:00Z'),
      snap('evening', '2026-08-10T23:00:00Z'),
    ];
    const gfsOnly: RetentionPolicy = { ...DEFAULT_RETENTION, keepLast: 0 };
    const result = planForget(snapshots, now, gfsOnly);
    // 'evening' is both the daily-bucket representative AND the last-success
    // (freshest ok snapshot overall) — still exactly one entry in keep.
    expect(result.keep).toEqual(['evening']);
    expect(sortedIds(result.forget)).toEqual(['morning', 'noon']);

    const withKeepLast = planForget(snapshots, now, DEFAULT_RETENTION);
    expect(withKeepLast.forget).toEqual([]);
  });

  it('30 daily snapshots: keeps the freshest 10 days, plus a monthly-boundary snapshot outside that window', () => {
    // now = 2026-03-15T00:00:00Z, one snapshot per day going back 29 days
    // (index 0 = today, index 29 = 2026-02-14). This spans two calendar
    // months: March (indices 0-14, 15 snapshots) and February (indices
    // 15-29, 15 snapshots).
    const now = new Date('2026-03-15T00:00:00Z');
    const ids: string[] = [];
    const snapshots: SnapshotMeta[] = [];
    for (let i = 0; i < 30; i++) {
      const id = `s${i}`;
      ids.push(id);
      const t = new Date(now.getTime() - i * 24 * 60 * 60 * 1000).toISOString();
      snapshots.push(snap(id, t));
    }

    const result = planForget(snapshots, now, DEFAULT_RETENTION);

    // Daily: freshest 10 distinct days => indices 0..9.
    // Monthly: distinct months present are March (freshest = index 0,
    // already in the daily set) and February (freshest = index 15, the
    // most recent February day, s15 = 2026-02-28) — both within the
    // keepMonthly=6 budget, so February's representative is added on top
    // of the daily-10 window.
    // Yearly: only 2026 present, freshest = index 0 (already covered).
    const expectedKeep = sortedIds([...ids.slice(0, 10), 's15']);
    expect(sortedIds(result.keep)).toEqual(expectedKeep);
    expect(result.keep).toHaveLength(11);

    const expectedForget = sortedIds(ids.filter((id) => !expectedKeep.includes(id)));
    expect(sortedIds(result.forget)).toEqual(expectedForget);
    expect(result.forget).toHaveLength(19);

    // Partition covers every input id exactly once.
    expect(sortedIds([...result.keep, ...result.forget])).toEqual(sortedIds(ids));
  });

  it('a snapshot with an unparseable time is excluded from every rule and always forgotten', () => {
    const now = new Date('2026-08-15T00:00:00Z');
    const snapshots: SnapshotMeta[] = [
      snap('good', '2026-08-14T00:00:00Z'),
      { id: 'bad-time', time: 'not-a-real-timestamp', predeploy: true, ok: true },
    ];
    const result = planForget(snapshots, now, DEFAULT_RETENTION);
    expect(result.keep).toEqual(['good']);
    expect(result.forget).toEqual(['bad-time']);
  });

  it('keep and forget partition the full input with no overlap, across a mixed realistic set', () => {
    const now = new Date('2026-08-15T00:00:00Z');
    const snapshots: SnapshotMeta[] = [
      snap('daily-recent', '2026-08-14T00:00:00Z'),
      snap('predeploy-recent', '2026-08-13T00:00:00Z', { predeploy: true }),
      snap('predeploy-old', '2025-01-01T00:00:00Z', { predeploy: true }),
      snap('failed-recent', '2026-08-12T00:00:00Z', { ok: false }),
      snap('yearly-old', '2024-06-01T00:00:00Z'),
      snap('ancient', '2019-01-01T00:00:00Z'),
    ];
    const result = planForget(snapshots, now, DEFAULT_RETENTION);
    const allIds = snapshots.map((s) => s.id);
    expect(sortedIds([...result.keep, ...result.forget])).toEqual(sortedIds(allIds));
    for (const id of result.keep) expect(result.forget).not.toContain(id);
  });

  // Coordinator review after task 1's acceptance flagged this Important
  // finding: rules 1 and 3 both require ok===true, so a set with NO
  // successful snapshot protects nothing at all — the most destructive
  // possible output of this module, and in task 2 it becomes a real
  // `restic forget --prune` over the whole repository. This test pins that
  // behavior down as DELIBERATE (see the EDGE CASE note in the module doc
  // comment on backup-retention.ts) rather than an accident this suite
  // failed to notice. The actual guardrail against forget-to-zero belongs
  // to task 2's prune executor, not to this pure policy function.
  it('EDGE CASE «все ok=false»: keepLast хранит новейшие; без него — forget всего (страховка runPrune)', () => {
    const now = new Date('2026-08-15T00:00:00Z');
    const snapshots: SnapshotMeta[] = [
      snap('failed-1', '2026-08-14T00:00:00Z', { ok: false }),
      snap('failed-2', '2026-08-13T00:00:00Z', { ok: false }),
      snap('failed-3', '2026-08-01T00:00:00Z', { ok: false }),
    ];
    // С BKP-F20 дефолтная политика больше не даёт «forget всего» на этом
    // входе: новейшие N держатся независимо от ok — снимок, помеченный
    // плохим в backup_runs, всё ещё может держать последние байты.
    const result = planForget(snapshots, now, DEFAULT_RETENTION);
    expect(sortedIds(result.keep)).toEqual(['failed-1', 'failed-2', 'failed-3']);

    // Прежний край (документированный в шапке модуля) достижим только с
    // keepLast: 0 — и от него по-прежнему страхует runPrune, не planForget.
    const gfsOnly: RetentionPolicy = { ...DEFAULT_RETENTION, keepLast: 0 };
    const bare = planForget(snapshots, now, gfsOnly);
    expect(bare.keep).toEqual([]);
    expect(sortedIds(bare.forget)).toEqual(['failed-1', 'failed-2', 'failed-3']);
  });

  it('a gap in the daily history makes the daily budget reach further back, not just the last N calendar days', () => {
    // keepDaily=3 with snapshots on day0, day1, then a multi-day gap, then
    // day7 and day8. The 3rd distinct day-with-a-snapshot walking from the
    // newest is day7 (6 calendar days after day1) — it must be kept even
    // though it is nowhere near "the last 3 calendar days before now". day8
    // is the 4th distinct day and falls outside the budget.
    const now = new Date('2026-08-15T00:00:00Z'); // day0
    const policy: RetentionPolicy = {
      keepDaily: 3,
      keepMonthly: 0,
      keepYearly: 0,
      predeployKeepDays: 0,
      keepLast: 0, // тесты GFS-семантики — keepLast проверяется своим блоком
    };
    const dayOffset = (n: number) =>
      new Date(now.getTime() - n * 24 * 60 * 60 * 1000).toISOString();
    const snapshots: SnapshotMeta[] = [
      snap('day0', dayOffset(0)),
      snap('day1', dayOffset(1)),
      // gap: no snapshots for offsets 2-6
      snap('day7', dayOffset(7)),
      snap('day8', dayOffset(8)),
    ];
    const result = planForget(snapshots, now, policy);
    expect(sortedIds(result.keep)).toEqual(['day0', 'day1', 'day7']);
    expect(result.forget).toEqual(['day8']);
  });

  it('a snapshot at 23:59:59 UTC on Dec 31 and one at 00:00:01 UTC on Jan 1 fall into different yearly buckets', () => {
    const now = new Date('2026-01-01T00:00:01Z');
    const policy: RetentionPolicy = {
      keepDaily: 0,
      keepMonthly: 0,
      keepYearly: 2,
      predeployKeepDays: 0,
      keepLast: 0, // тесты GFS-семантики — keepLast проверяется своим блоком
    };
    const snapshots: SnapshotMeta[] = [
      snap('startof2026', '2026-01-01T00:00:01Z'),
      snap('endof2025', '2025-12-31T23:59:59Z'),
    ];
    const result = planForget(snapshots, now, policy);
    // If both fell into the same bucket, only the freshest (startof2026)
    // would be kept as that bucket's representative and endof2025 would be
    // forgotten. Both being kept proves they were counted as two distinct
    // yearly buckets (2025 and 2026), each within the keepYearly=2 budget.
    expect(sortedIds(result.keep)).toEqual(['endof2025', 'startof2026']);
    expect(result.forget).toEqual([]);
  });
});
