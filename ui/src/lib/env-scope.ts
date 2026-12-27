export { isBuildExposed, BUILD_EXPOSED_PREFIXES } from '@fd/shared';
import { platformManagedEnvKeys, type PlatformEnvKeyNote } from '@fd/shared';
import type { EnvPreviewSource, EnvVariableOrigin } from '@fd/shared';
import type { DotenvEntry } from './dotenv';

/** What `getProjectEnvVars` sends instead of a secret's real value — matches
 * the server's `ENV_MASK` (`project-service.ts`). A row still carrying this
 * literal string has never been revealed or edited since load. */
export const ENV_MASK = '••••••••';

/** The same key normalization the value editor's key `<Input>` applies on
 * every keystroke — uppercase, strip anything but `A-Z0-9_`. Reused by
 * `applyDotenvImport` so an imported key ends up identical to what typing it
 * by hand would have produced. */
export function normalizeEnvKey(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9_]/g, '');
}

/**
 * Shape every env-row-ish object the panel deals with satisfies — the fields
 * `serviceId` alone determines ownership by (D-P3-2's `resolveEnvRows`
 * merge): `null` means the row is shared at the project level, a service id
 * means that service owns the row.
 */
export interface EnvRowLike {
  key: string;
  serviceId: string | null;
}

/**
 * The rows a service actually owns out of a merged (shared ∪ own) set — NOT
 * the inherited shared rows a service's own set shadows. `GET /:id/env` with
 * `serviceId` returns shared ∪ own with own winning on a key collision
 * (server's `resolveEnvRows`); saving that response straight back would fork
 * every inherited shared key into a permanent per-service copy on the very
 * first save. So editors that scope to one service must first strip the
 * merged response down to this.
 */
export function ownRows<T extends EnvRowLike>(merged: T[], serviceId: string): T[] {
  return merged.filter((row) => row.serviceId === serviceId);
}

/**
 * Keys the service's own set shadows: present in the project's `shared` set
 * AND owned by the service (i.e. the service redefined a key that also
 * exists at the project level).
 */
export function overriddenKeys(
  shared: EnvRowLike[],
  merged: EnvRowLike[],
  serviceId: string,
): Set<string> {
  const sharedKeys = new Set(shared.map((row) => row.key));
  const own = ownRows(merged, serviceId);
  return new Set(own.filter((row) => sharedKeys.has(row.key)).map((row) => row.key));
}

/** Shape a saved/loaded env row needs for `snapshotEnvRows` — value,
 * secret-ness and the «в сборку» opt-in, on top of the key. */
export interface EnvRowValueLike {
  key: string;
  value?: string | null;
  isSecret: boolean;
  buildExposed?: boolean;
}

/**
 * A content fingerprint of one scope's env rows — the project (`serviceId`
 * omitted/`undefined`) or one service's own set (`serviceId` given) — for
 * deciding whether a background refetch actually changed anything worth
 * re-syncing local editor state over.
 *
 * Scoping the fingerprint by `projectId`+`serviceId`, not just row content,
 * matters: a component instance can be reused across a scope switch (e.g.
 * `EnvEditorCard` isn't remounted when the project-env page's tab switcher
 * moves from service A to service B — same JSX position, no `key` prop).
 * Two *different* scopes with identical (e.g. both empty) row content must
 * still be recognized as "changed" so the editor actually re-syncs instead
 * of keeping scope A's stale (possibly locally-edited) rows displayed —
 * and savable — under scope B's identity.
 */
export function snapshotEnvRows(
  projectId: string,
  serviceId: string | undefined,
  rows: EnvRowValueLike[],
): string {
  return JSON.stringify({
    projectId,
    serviceId: serviceId ?? null,
    rows: rows.map((r) => ({
      key: r.key,
      value: r.value ?? '',
      isSecret: r.isSecret,
      buildExposed: r.buildExposed ?? false,
    })),
  });
}

/**
 * Whether an env editor should re-sync its local (possibly locally-edited)
 * state from a freshly-fetched `nextSnapshot`. `prevSnapshot` is `null`
 * before the first sync — always resyncs then. Otherwise resyncs only when
 * the fingerprint actually differs, so a background refetch that returns
 * the exact same scope with the exact same rows doesn't clobber a pending
 * unsaved edit (e.g. a row just added by the "Переопределить" flow).
 */
export function shouldResyncEnvRows(prevSnapshot: string | null, nextSnapshot: string): boolean {
  return prevSnapshot !== nextSnapshot;
}

/**
 * Russian label for each `EnvPreviewVar.source`, for the "Итоговое
 * окружение" preview dialog's Источник column (Task 6). Verbatim copy from
 * the task brief — `frostdeploy.json` is shown as-is, not translated.
 */
export const ENV_PREVIEW_SOURCE_LABELS: Record<EnvPreviewSource, string> = {
  project: 'проект',
  service: 'сервис',
  'frostdeploy.json': 'frostdeploy.json',
  // §9.5: самый нижний слой — то, что платформа подставляет сама
  // (`FD_SHARED_DIR`, порты соседних сервисов). Переменная с тем же именем из
  // панели или из `run.env` его перекрывает, и тогда строки «платформа» в
  // превью нет вовсе.
  platform: 'платформа',
};

/**
 * Что показать в колонке «Значение» превью окружения (§9.5).
 *
 * Переменная со значением, которого ЕЩЁ НЕТ (`EnvPreviewVar.pending` — сегодня
 * это ровно `FD_SVC_<ИМЯ>_PORT` соседа, которому платформа выделит порт первым
 * деплоем), приезжает с пустым `value`. Пустая ячейка читалась бы как
 * «переменная есть, значение пустое» — то есть ровно как `FOO=`; поэтому
 * пустоту подписываем словами, а не оставляем пустотой.
 *
 * Прятать такую строку было бы враньём в другую сторону: переменная у процесса
 * будет, и код, который её читает, писать можно уже сейчас.
 */
export function envPreviewValueText(row: { value: string; pending?: boolean }): {
  text: string;
  pending: boolean;
} {
  if (row.pending) return { text: 'появится после первого деплоя', pending: true };
  return { text: row.value, pending: false };
}

/**
 * Keys that appear more than once within ONE editor's own list — the
 * project's shared set, or a single service's own set — never across scopes.
 * A service shadowing a shared key (`overriddenKeys` above) is allowed by
 * design and must never be flagged here; this only ever compares siblings
 * within the exact `vars` array passed in. Blank keys are excluded — an
 * unfinished row (just added, not yet named) would otherwise flag every
 * other blank row as its "duplicate".
 */
export function duplicateEnvKeys(vars: Array<{ key: string }>): Set<string> {
  const seen = new Set<string>();
  const dupes = new Set<string>();
  for (const v of vars) {
    if (!v.key) continue;
    if (seen.has(v.key)) dupes.add(v.key);
    seen.add(v.key);
  }
  return dupes;
}

/** Shape the env editor's local (unsaved) row state satisfies — what
 * `applyDotenvImport` reads and returns. Structurally identical to
 * `EnvVarEditor`'s `EnvVar`; kept separate so this file doesn't import a
 * component module. */
export interface EditableEnvRow {
  key: string;
  value: string;
  isSecret: boolean;
  buildExposed?: boolean;
}

/**
 * Apply a parsed .env file onto the current editor rows (the ".env import"
 * button). Approved behavior: a key already present in `vars` gets its VALUE
 * overwritten — `isSecret`/`buildExposed` are left alone, so a variable
 * deliberately marked public stays public even if the imported file
 * redefines it. A key not already present is appended as a new row with
 * `isSecret: true` (the same default the "Добавить" button uses — safer than
 * guessing from the key name). Keys are normalized the same way typing them
 * would be (`normalizeEnvKey`); a key that normalizes to empty is dropped.
 * Duplicate keys within `entries` itself resolve last-wins, same as a real
 * dotenv loader — `parseDotenv` deliberately keeps every occurrence and
 * leaves this resolution to the caller.
 */
export function applyDotenvImport(
  vars: EditableEnvRow[],
  entries: DotenvEntry[],
): { rows: EditableEnvRow[]; added: number; updated: number } {
  const byKey = new Map(vars.map((v) => [v.key, v]));
  const order = vars.map((v) => v.key);
  let added = 0;
  let updated = 0;

  for (const entry of entries) {
    const key = normalizeEnvKey(entry.key);
    if (!key) continue;

    const existing = byKey.get(key);
    if (existing) {
      if (existing.value !== entry.value) updated++;
      byKey.set(key, { ...existing, value: entry.value });
    } else {
      order.push(key);
      byKey.set(key, { key, value: entry.value, isSecret: true, buildExposed: false });
      added++;
    }
  }

  return { rows: order.map((key) => byKey.get(key)!), added, updated };
}

/**
 * Платформенные ключи среди импортируемых из `.env` — то, о чём панель обязана
 * предупредить ДО сохранения (дефект A3, живой деплой InstaSlider 2026-09-01).
 *
 * Ключи прогоняются через `normalizeEnvKey` — ровно так же, как их принимает
 * сам `applyDotenvImport`; иначе строка `database_url=...` проехала бы молча, а
 * в редакторе появилась бы уже как `DATABASE_URL`.
 *
 * Что считать платформенным, решает ОДИН список на весь продукт —
 * `platformManagedEnvKeys` в `packages/shared/src/constants/platform-env.ts`.
 * Здесь только приведение входа.
 */
export function platformKeysInImport(entries: DotenvEntry[]): PlatformEnvKeyNote[] {
  return platformManagedEnvKeys(
    entries.map((entry) => normalizeEnvKey(entry.key)).filter((key) => key.length > 0),
  );
}

/**
 * Строка редактора глазами предупреждения о платформенных ключах: имя ключа и
 * происхождение (`GET /:id/env`, §9.7).
 */
export interface EnvOriginRow {
  key: string;
  origin?: EnvVariableOrigin;
}

/**
 * Какие из платформенных ключей импорта показывать предупреждением (§9.7).
 *
 * Две отсечки, и обе про честность:
 * - ключа, которого в редакторе уже нет (владелец убрал строку руками),
 *   в предупреждении быть не должно — повода нет;
 * - строку, которую записала САМА платформа (`origin: 'platform'` — сегодня
 *   это `DATABASE_URL` управляемой базы), предупреждение обходит стороной.
 *   Она законна, у неё есть собственный бейдж «записала платформа», и второе
 *   сообщение рядом было бы шумом. Хуже того: у предупреждения есть кнопка
 *   «Убрать эти ключи» — на платформенной строке она предлагает снести
 *   строку подключения управляемой базы, то есть чинить то, что не сломано.
 *
 * Дефект A3 (ради которого предупреждение и заведено) при этом остаётся
 * пойманным: там управляемой базы НЕ БЫЛО, значит `DATABASE_URL` из
 * dev-`.env` — строка владельца, `origin` у неё не `platform`, и
 * предупреждение показывается.
 */
export function visiblePlatformKeyNotes(
  notes: PlatformEnvKeyNote[],
  rows: EnvOriginRow[],
): PlatformEnvKeyNote[] {
  return notes.filter((note) => {
    const row = rows.find((r) => r.key === note.key);
    return !!row && row.origin !== 'platform';
  });
}

/**
 * key -> names of the services that own (i.e. override) that key, in the
 * order the services were passed. Every key any service owns is included;
 * callers look up only the keys they care about (typically the project's
 * shared keys). Keys nobody owns are absent from the map.
 */
export function overridesByKey(
  services: Array<{ id: string; name: string; rows: EnvRowLike[] }>,
): Map<string, string[]> {
  const result = new Map<string, string[]>();
  for (const service of services) {
    for (const row of service.rows) {
      if (row.serviceId !== service.id) continue;
      const owners = result.get(row.key);
      if (owners) {
        owners.push(service.name);
      } else {
        result.set(row.key, [service.name]);
      }
    }
  }
  return result;
}
