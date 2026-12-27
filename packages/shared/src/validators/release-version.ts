/**
 * Форма номера релиза — `X.Y.Z` или `X.Y.Z-rc.N`, ровно та, которую пропускает
 * `scripts/release.sh` перед тегированием. ЕДИНСТВЕННАЯ копия регэкспа: её же
 * читает `server/src/lib/app-version.ts` (версия с диска) и проверка
 * `releases/latest` в `self-update-service.ts` (версия из сети).
 */
export const RELEASE_VERSION_PATTERN = /^\d+\.\d+\.\d+(-rc\.\d+)?$/;

export function isReleaseVersion(value: string): boolean {
  return RELEASE_VERSION_PATTERN.test(value);
}

/** Тег GitHub Release (`v0.20.0`) → номер (`0.20.0`); всё остальное → null. */
export function normalizeReleaseTag(tag: string): string | null {
  const bare = tag.startsWith('v') ? tag.slice(1) : tag;
  return isReleaseVersion(bare) ? bare : null;
}

function parse(v: string): { core: [number, number, number]; rc: number | null } {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-rc\.(\d+))?$/.exec(v);
  if (!m) throw new Error(`Not a release version: ${JSON.stringify(v)}`);
  return {
    core: [Number(m[1]), Number(m[2]), Number(m[3])],
    rc: m[4] === undefined ? null : Number(m[4]),
  };
}

/** -1 если a < b, 1 если a > b, 0 если равны. `0.19.0-rc.N` < `0.19.0`. */
export function compareReleaseVersions(a: string, b: string): -1 | 0 | 1 {
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    if (pa.core[i]! !== pb.core[i]!) return pa.core[i]! < pb.core[i]! ? -1 : 1;
  }
  if (pa.rc === pb.rc) return 0;
  if (pa.rc === null) return 1;
  if (pb.rc === null) return -1;
  return pa.rc < pb.rc ? -1 : 1;
}
