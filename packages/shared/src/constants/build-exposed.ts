/**
 * Env prefixes a framework embeds into its CLIENT bundle. Values under these
 * keys are public by construction — the build output publishes them — so making
 * them visible to the build discloses nothing new. Everything else stays out of
 * the build environment unless the owner ticks `buildExposed` on that one
 * variable (these prefixes are the only AUTOMATIC pass): it is argv to sudo
 * (server/src/pipeline/build-user.ts), i.e. visible in `ps` to every account on
 * the host, and it is executed alongside every transitive dependency of the
 * project.
 *
 * NOT keyed off `isSecret` — that column drives the panel's show/hide eye, not
 * a security classification.
 *
 * Single source of truth (was duplicated in server/src/pipeline/deploy-pipeline.ts
 * and ui/src/components/env-var-editor.tsx before this moved here).
 */
export const BUILD_EXPOSED_PREFIXES = [
  'PUBLIC_',
  'VITE_',
  'NEXT_PUBLIC_',
  'GATSBY_',
  'NUXT_PUBLIC_',
  'REACT_APP_',
] as const;

/**
 * Whether a key matches one of the build-exposed prefixes. The match is
 * case-sensitive and anchored at the start of the key: `PUBLIC_X` passes,
 * `MY_PUBLIC_X` does not (it is not a framework-recognised public prefix and
 * would leak a possibly-secret value into the build).
 */
export function isBuildExposed(key: string): boolean {
  return BUILD_EXPOSED_PREFIXES.some((prefix) => key.startsWith(prefix));
}
