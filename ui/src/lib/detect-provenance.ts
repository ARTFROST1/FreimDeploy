import type { DetectResult, DetectSource } from '@fd/shared';

/**
 * How to badge a detected field in the new-project wizard:
 * - `'file'` — the value came straight from the repo's own `frostdeploy.json`
 *   (badge text «из frostdeploy.json»). The repo is driving this field.
 * - `'auto'` — the tree-detection heuristics found it on their own (no badge
 *   text change here; the caller keeps its existing "Определено автоматически"
 *   copy for this case).
 * - `null` — nothing to show: no detection ran, the field is a `'fallback'`
 *   guess (never badge a guess as a finding — the bug behind plan §2.2), or
 *   the user has since edited the value away from what was detected.
 */
export type ProvenanceBadge = 'file' | 'auto' | null;

/** The subset of the wizard's form state a field's badge depends on. */
export interface DetectionFormSnapshot {
  framework: string | null;
  buildCmd: string;
  startCmd: string;
  rootDir: string;
}

export interface DetectionBadges {
  framework: ProvenanceBadge;
  buildCmd: ProvenanceBadge;
  startCmd: ProvenanceBadge;
  rootDir: ProvenanceBadge;
}

const NO_BADGES: DetectionBadges = {
  framework: null,
  buildCmd: null,
  startCmd: null,
  rootDir: null,
};

function badgeFor(
  source: DetectSource,
  currentValue: string,
  detectedValue: string,
): ProvenanceBadge {
  if (currentValue !== detectedValue) return null; // edited away — never keep a stale badge
  if (source === 'frostdeploy.json') return 'file';
  if (source === 'detected') return 'auto';
  return null; // 'fallback' — a guess, never badge it as a finding
}

/**
 * Root dir has its own provenance shape (`'user' | 'frostdeploy.json' |
 * null`, see `DetectResult['sources']['rootDir']`) — there is no `'detected'`
 * heuristic value for it, so `'auto'` never applies here.
 */
function rootDirBadge(detected: DetectResult, currentRootDir: string): ProvenanceBadge {
  if (detected.sources.rootDir !== 'frostdeploy.json') return null;
  if (!detected.rootDir) return null;
  return currentRootDir === detected.rootDir ? 'file' : null;
}

/**
 * Per-field provenance badges for the wizard's Step 1 (framework picker +
 * Build/Start preview) and Step 2 (config inputs) — derived from the
 * `DetectResult.sources` the server already computed, compared against the
 * form's CURRENT values so a field the user has since edited never keeps a
 * badge that no longer describes it (same edited-away check the existing
 * `detected && form.framework === detected.framework` line used, generalized
 * to every field and to `sources` instead of assuming "matches ⇒ detected").
 */
export function detectionBadges(
  detected: DetectResult | null,
  form: DetectionFormSnapshot,
): DetectionBadges {
  // Finding I-2: the panel updates via archive (see the comment in
  // ui/src/api/client.ts) — the dist UI can outrun the server, and an older
  // server's /detect response predates `sources` entirely. Optional-chain
  // rather than assume the shape: no badges is the correct degraded
  // behavior for a legacy response, not a crash.
  if (!detected?.sources) return NO_BADGES;
  return {
    framework: badgeFor(detected.sources.framework, form.framework ?? '', detected.framework),
    buildCmd: badgeFor(detected.sources.buildCmd, form.buildCmd, detected.buildCmd ?? ''),
    startCmd: badgeFor(detected.sources.startCmd, form.startCmd, detected.startCmd ?? ''),
    rootDir: rootDirBadge(detected, form.rootDir),
  };
}

/**
 * Root dir prefill (task 3, §2): when the repo's `frostdeploy.json` declares
 * `rootDir` (monorepo case), prefill the wizard's Root directory field with
 * it — but never clobber a value the user already typed, same
 * `p.name || extractRepoName(url)` pattern the repo-name prefill already
 * uses elsewhere in the wizard.
 */
export function prefillRootDir(detected: DetectResult, currentRootDir: string): string {
  if (currentRootDir) return currentRootDir;
  // Same legacy-response guard as detectionBadges above — an older server's
  // response has no `sources` at all, so there is nothing safe to prefill
  // from (optional chaining rather than a crash on `.rootDir` of undefined).
  if (detected?.sources?.rootDir === 'frostdeploy.json' && detected.rootDir) {
    return detected.rootDir;
  }
  return currentRootDir;
}

/**
 * Whether to show the honest "nothing found, check Root directory" hint
 * (task 3, §4) in place of a confident detection result.
 *
 * Carried finding from the Task 2 review: a repo whose `frostdeploy.json`
 * declares only `services[]` (no root-level `kind`/`build`/`run`) makes
 * `/detect` report `nothingDetected: true` even though the repo IS
 * configured — it's just configured as services, which `/detect-services`
 * reports separately. So the hint is suppressed whenever the multi-service
 * step has rows to show, or the single detected service came straight from
 * the file (`DetectedService.fromConfig`) — either means the repo is not, in
 * fact, unconfigured.
 */
export function shouldShowNothingDetectedHint(
  detected: DetectResult | null,
  opts: { hasMultiServiceRows: boolean; singleServiceFromConfig: boolean },
): boolean {
  if (!detected || !detected.nothingDetected) return false;
  if (opts.hasMultiServiceRows || opts.singleServiceFromConfig) return false;
  return true;
}
