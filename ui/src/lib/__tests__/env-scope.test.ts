import { describe, it, expect } from 'vitest';
import {
  ownRows,
  overriddenKeys,
  overridesByKey,
  duplicateEnvKeys,
  normalizeEnvKey,
  applyDotenvImport,
  platformKeysInImport,
  visiblePlatformKeyNotes,
  snapshotEnvRows,
  shouldResyncEnvRows,
  ENV_PREVIEW_SOURCE_LABELS,
  envPreviewValueText,
  type EnvRowLike,
  type EnvRowValueLike,
  type EditableEnvRow,
} from '../env-scope';
import type { EnvPreviewSource } from '@fd/shared';

function row(key: string, serviceId: string | null): EnvRowLike {
  return { key, serviceId };
}

describe('ownRows', () => {
  it('is empty for an empty merged set', () => {
    expect(ownRows([], 'svc-1')).toEqual([]);
  });

  it('keeps only rows owned by the given service, dropping inherited ones', () => {
    const merged = [row('SHARED_A', null), row('OWN_B', 'svc-1'), row('OTHER_C', 'svc-2')];
    expect(ownRows(merged, 'svc-1')).toEqual([row('OWN_B', 'svc-1')]);
  });

  it('returns nothing when the service owns none of the merged rows', () => {
    const merged = [row('SHARED_A', null), row('OTHER_C', 'svc-2')];
    expect(ownRows(merged, 'svc-1')).toEqual([]);
  });
});

describe('overriddenKeys', () => {
  it('is empty when both shared and merged are empty', () => {
    expect(overriddenKeys([], [], 'svc-1')).toEqual(new Set());
  });

  it('excludes a key the service owns but that has no shared counterpart', () => {
    const shared: EnvRowLike[] = [];
    const merged = [row('OWN_ONLY', 'svc-1')];
    expect(overriddenKeys(shared, merged, 'svc-1')).toEqual(new Set());
  });

  it('excludes a shared key the service does not own (not overridden)', () => {
    const shared = [row('SHARED_ONLY', null)];
    const merged = [row('SHARED_ONLY', null)];
    expect(overriddenKeys(shared, merged, 'svc-1')).toEqual(new Set());
  });

  it('includes a key present in shared AND owned by the service (actually overridden)', () => {
    const shared = [row('BOTH', null)];
    const merged = [row('BOTH', 'svc-1')];
    expect(overriddenKeys(shared, merged, 'svc-1')).toEqual(new Set(['BOTH']));
  });

  it('ignores rows owned by a different service', () => {
    const shared = [row('BOTH', null)];
    const merged = [row('BOTH', 'svc-2')];
    expect(overriddenKeys(shared, merged, 'svc-1')).toEqual(new Set());
  });
});

describe('overridesByKey', () => {
  it('is empty with no services', () => {
    expect(overridesByKey([])).toEqual(new Map());
  });

  it('omits keys nobody owns', () => {
    const services = [{ id: 'svc-1', name: 'Web', rows: [row('SHARED_ONLY', null)] }];
    expect(overridesByKey(services)).toEqual(new Map());
  });

  it('maps a key to the single service that owns it', () => {
    const services = [{ id: 'svc-1', name: 'Web', rows: [row('KEY_A', 'svc-1')] }];
    expect(overridesByKey(services)).toEqual(new Map([['KEY_A', ['Web']]]));
  });

  it('lists multiple services owning the same key, in the order services were passed', () => {
    const services = [
      { id: 'svc-1', name: 'Web', rows: [row('SHARED_KEY', 'svc-1')] },
      { id: 'svc-2', name: 'Worker', rows: [row('SHARED_KEY', 'svc-2')] },
    ];
    expect(overridesByKey(services)).toEqual(new Map([['SHARED_KEY', ['Web', 'Worker']]]));
  });

  it('only counts rows a service actually owns, not rows merged in from elsewhere', () => {
    const services = [
      { id: 'svc-1', name: 'Web', rows: [row('KEY_A', 'svc-1'), row('INHERITED', null)] },
    ];
    expect(overridesByKey(services)).toEqual(new Map([['KEY_A', ['Web']]]));
  });
});

function valueRow(key: string, value: string, isSecret = false): EnvRowValueLike {
  return { key, value, isSecret };
}

describe('snapshotEnvRows', () => {
  it('is stable for the same projectId, serviceId and rows', () => {
    const a = snapshotEnvRows('proj-1', 'svc-1', [valueRow('FOO', 'bar')]);
    const b = snapshotEnvRows('proj-1', 'svc-1', [valueRow('FOO', 'bar')]);
    expect(a).toEqual(b);
  });

  it('differs when the row content differs', () => {
    const a = snapshotEnvRows('proj-1', 'svc-1', [valueRow('FOO', 'bar')]);
    const b = snapshotEnvRows('proj-1', 'svc-1', [valueRow('FOO', 'baz')]);
    expect(a).not.toEqual(b);
  });

  // Regression for the Task 4 review finding: `EnvEditorCard`/`ServiceEnvSet`
  // are reused (not remounted) across a scope switch in the project-env
  // page's tab switcher, so a snapshot keyed on row content alone treated
  // "service A, no own rows" and "service B, no own rows" as identical —
  // suppressing the re-sync and letting service A's pending unsaved edit
  // (e.g. a just-added override row) survive into service B's editor and
  // get saved under service B's identity.
  it('differs between two services with byte-identical (including empty) row content', () => {
    const a = snapshotEnvRows('proj-1', 'svc-A', []);
    const b = snapshotEnvRows('proj-1', 'svc-B', []);
    expect(a).not.toEqual(b);
  });

  it('differs between the shared scope (no serviceId) and a service scope with the same rows', () => {
    const shared = snapshotEnvRows('proj-1', undefined, [valueRow('FOO', 'bar')]);
    const scoped = snapshotEnvRows('proj-1', 'svc-1', [valueRow('FOO', 'bar')]);
    expect(shared).not.toEqual(scoped);
  });

  it('differs between two different projects with the same serviceId and rows', () => {
    const a = snapshotEnvRows('proj-1', 'svc-1', [valueRow('FOO', 'bar')]);
    const b = snapshotEnvRows('proj-2', 'svc-1', [valueRow('FOO', 'bar')]);
    expect(a).not.toEqual(b);
  });

  it('normalizes a null/undefined value the same as an empty string', () => {
    const a = snapshotEnvRows('proj-1', 'svc-1', [{ key: 'FOO', value: null, isSecret: false }]);
    const b = snapshotEnvRows('proj-1', 'svc-1', [{ key: 'FOO', value: '', isSecret: false }]);
    expect(a).toEqual(b);
  });
});

describe('shouldResyncEnvRows', () => {
  it('resyncs on the very first sync (prevSnapshot is null)', () => {
    expect(shouldResyncEnvRows(null, snapshotEnvRows('proj-1', 'svc-1', []))).toBe(true);
  });

  it('does not resync when the snapshot is unchanged', () => {
    const snap = snapshotEnvRows('proj-1', 'svc-1', [valueRow('FOO', 'bar')]);
    expect(shouldResyncEnvRows(snap, snap)).toBe(false);
  });

  it('resyncs when the snapshot changed', () => {
    const prev = snapshotEnvRows('proj-1', 'svc-1', [valueRow('FOO', 'bar')]);
    const next = snapshotEnvRows('proj-1', 'svc-1', [valueRow('FOO', 'baz')]);
    expect(shouldResyncEnvRows(prev, next)).toBe(true);
  });
});

describe('duplicateEnvKeys', () => {
  it('is empty for an empty list', () => {
    expect(duplicateEnvKeys([])).toEqual(new Set());
  });

  it('is empty when every key is unique', () => {
    expect(duplicateEnvKeys([{ key: 'A' }, { key: 'B' }, { key: 'C' }])).toEqual(new Set());
  });

  it('flags a key repeated across rows', () => {
    expect(duplicateEnvKeys([{ key: 'A' }, { key: 'B' }, { key: 'A' }])).toEqual(new Set(['A']));
  });

  it('flags a key repeated 3+ times only once', () => {
    expect(duplicateEnvKeys([{ key: 'A' }, { key: 'A' }, { key: 'A' }])).toEqual(new Set(['A']));
  });

  it('flags multiple independently duplicated keys', () => {
    const vars = [{ key: 'A' }, { key: 'B' }, { key: 'A' }, { key: 'B' }];
    expect(duplicateEnvKeys(vars)).toEqual(new Set(['A', 'B']));
  });

  it('ignores blank keys — an unfinished row is not a duplicate of another unfinished row', () => {
    expect(duplicateEnvKeys([{ key: '' }, { key: '' }, { key: 'A' }])).toEqual(new Set());
  });
});

describe('normalizeEnvKey', () => {
  it('uppercases and strips anything but A-Z0-9_', () => {
    expect(normalizeEnvKey('my-key.name')).toBe('MYKEYNAME');
  });

  it('leaves an already-valid key untouched', () => {
    expect(normalizeEnvKey('API_TOKEN_2')).toBe('API_TOKEN_2');
  });

  it('is empty for a key with no valid characters', () => {
    expect(normalizeEnvKey('!!!')).toBe('');
  });
});

describe('applyDotenvImport', () => {
  function row(key: string, value: string, isSecret = false): EditableEnvRow {
    return { key, value, isSecret, buildExposed: false };
  }

  it('is a no-op on an empty import', () => {
    const vars = [row('A', '1')];
    expect(applyDotenvImport(vars, [])).toEqual({ rows: vars, added: 0, updated: 0 });
  });

  it('overwrites the VALUE of an existing key, keeping isSecret/buildExposed', () => {
    const vars = [row('A', 'old', true)];
    const result = applyDotenvImport(vars, [{ key: 'A', value: 'new' }]);
    expect(result).toEqual({
      rows: [{ key: 'A', value: 'new', isSecret: true, buildExposed: false }],
      added: 0,
      updated: 1,
    });
  });

  it('does not count an overwrite with the SAME value as updated', () => {
    const vars = [row('A', 'same')];
    const result = applyDotenvImport(vars, [{ key: 'A', value: 'same' }]);
    expect(result.updated).toBe(0);
    expect(result.added).toBe(0);
  });

  it('appends a new key as isSecret:true, buildExposed:false, at the end', () => {
    const vars = [row('A', '1')];
    const result = applyDotenvImport(vars, [{ key: 'B', value: '2' }]);
    expect(result).toEqual({
      rows: [row('A', '1'), { key: 'B', value: '2', isSecret: true, buildExposed: false }],
      added: 1,
      updated: 0,
    });
  });

  it('normalizes an imported key the same way typing it would', () => {
    const result = applyDotenvImport([], [{ key: 'my-key', value: 'v' }]);
    expect(result.rows).toEqual([
      { key: 'MYKEY', value: 'v', isSecret: true, buildExposed: false },
    ]);
  });

  it('drops an entry whose key normalizes to empty', () => {
    const result = applyDotenvImport([], [{ key: '!!!', value: 'v' }]);
    expect(result).toEqual({ rows: [], added: 0, updated: 0 });
  });

  it('resolves a duplicate key within the import itself as last-wins', () => {
    const result = applyDotenvImport(
      [],
      [
        { key: 'A', value: 'first' },
        { key: 'A', value: 'second' },
      ],
    );
    expect(result.rows).toEqual([
      { key: 'A', value: 'second', isSecret: true, buildExposed: false },
    ]);
    expect(result.added).toBe(1);
  });

  it('mixes new and existing keys in one import', () => {
    const vars = [row('EXISTING', 'old-value', true)];
    const result = applyDotenvImport(vars, [
      { key: 'EXISTING', value: 'new-value' },
      { key: 'FRESH', value: 'fresh-value' },
    ]);
    expect(result.rows).toEqual([
      { key: 'EXISTING', value: 'new-value', isSecret: true, buildExposed: false },
      { key: 'FRESH', value: 'fresh-value', isSecret: true, buildExposed: false },
    ]);
    expect(result).toMatchObject({ added: 1, updated: 1 });
  });
});

describe('ENV_PREVIEW_SOURCE_LABELS', () => {
  it('has a Russian label for every EnvPreviewSource, verbatim per the task brief', () => {
    expect(ENV_PREVIEW_SOURCE_LABELS).toEqual({
      project: 'проект',
      service: 'сервис',
      'frostdeploy.json': 'frostdeploy.json',
      platform: 'платформа',
    });
  });

  it('covers exactly the four EnvPreviewSource values — a switch/map would silently drop a fifth', () => {
    const sources: EnvPreviewSource[] = ['project', 'service', 'frostdeploy.json', 'platform'];
    for (const source of sources) {
      expect(ENV_PREVIEW_SOURCE_LABELS[source]).toBeTypeOf('string');
    }
    expect(Object.keys(ENV_PREVIEW_SOURCE_LABELS).sort()).toEqual(sources.sort());
  });
});

/**
 * Дефект A3 живого деплоя InstaSlider (2026-09-01): импорт dev-`.env` молча
 * притащил `DATABASE_URL` на localhost, управляемая база создана не была, и
 * `api`/`worker` ушли в crash-loop при зелёном на вид деплое. Предупреждение
 * должно приходить в момент импорта, а не отказом 409 при создании базы.
 */
describe('platformKeysInImport', () => {
  it('находит платформенный ключ среди импортируемых', () => {
    const found = platformKeysInImport([
      { key: 'OWNER_EMAIL', value: 'a@b.c' },
      { key: 'DATABASE_URL', value: 'postgres://dev@localhost:5432/app' },
    ]);
    expect(found.map((c) => c.key)).toEqual(['DATABASE_URL']);
  });

  it('нормализует ключ так же, как это делает сам импорт', () => {
    // `applyDotenvImport` пропускает ключи через `normalizeEnvKey`; предупреждение
    // обязано смотреть на ТО ЖЕ имя, иначе `database_url` проедет молча.
    expect(platformKeysInImport([{ key: 'database_url', value: 'x' }]).map((c) => c.key)).toEqual([
      'DATABASE_URL',
    ]);
  });

  it('обычный .env проекта не даёт предупреждений', () => {
    expect(
      platformKeysInImport([
        { key: 'PUBLIC_BASE_URL', value: 'https://example.com' },
        { key: 'POYO_MODE', value: 'mock' },
      ]),
    ).toEqual([]);
  });
});

describe('envPreviewValueText (§9.5)', () => {
  it('обычная строка показывается своим значением', () => {
    expect(envPreviewValueText({ value: 'postgres://…', pending: false })).toEqual({
      text: 'postgres://…',
      pending: false,
    });
  });

  it('значения ещё нет — пустоту подписываем словами, а не оставляем пустотой', () => {
    // Пустая ячейка читается как `FOO=` (переменная есть, значение пустое), а
    // это другой факт: у `FD_SVC_<ИМЯ>_PORT` соседа порта ещё НЕ существует —
    // его выдаст первый деплой.
    expect(envPreviewValueText({ value: '', pending: true })).toEqual({
      text: 'появится после первого деплоя',
      pending: true,
    });
  });

  it('старый бэкенд без поля pending деградирует в обычную строку', () => {
    // Панель ставится архивом и может обогнать сервер.
    expect(envPreviewValueText({ value: '/srv/…/shared' })).toEqual({
      text: '/srv/…/shared',
      pending: false,
    });
  });
});

describe('visiblePlatformKeyNotes (§9.7)', () => {
  const note = { key: 'DATABASE_URL', reason: 'строку подключения пишет управляемая база' };

  it('ключа в редакторе больше нет — повода предупреждать тоже', () => {
    expect(visiblePlatformKeyNotes([note], [{ key: 'API_TOKEN' }])).toEqual([]);
  });

  it('дефект A3 остаётся пойманным: управляемой базы нет, строка — владельца', () => {
    // Именно этот случай стоил живого деплоя: dev-`.env` занёс чужой
    // DATABASE_URL, база не создавалась, сервисы ушли в crash-loop.
    expect(visiblePlatformKeyNotes([note], [{ key: 'DATABASE_URL', origin: 'owner' }])).toEqual([
      note,
    ]);
  });

  it('строку записала САМА платформа — предупреждения нет', () => {
    // У неё есть свой бейдж, а кнопка «Убрать эти ключи» на ней предлагала бы
    // снести строку подключения управляемой базы.
    expect(visiblePlatformKeyNotes([note], [{ key: 'DATABASE_URL', origin: 'platform' }])).toEqual(
      [],
    );
  });

  it('старый бэкенд без origin ведёт себя как до §9.7', () => {
    expect(visiblePlatformKeyNotes([note], [{ key: 'DATABASE_URL' }])).toEqual([note]);
  });
});
