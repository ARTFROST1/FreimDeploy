import type { Framework } from './project.js';
import type { ServiceRole, ServiceRuntime } from './service.js';

/**
 * Who decided a detected field's value:
 * - `'frostdeploy.json'` — the repo's own config file (highest priority; the
 *   same file `parseFrostdeployConfig` feeds the deploy pipeline, so the
 *   wizard and the deploy can never disagree about what it means).
 * - `'detected'` — the tree-detection heuristics in detector-service.ts
 *   actually found something (a dependency marker, a config file, a
 *   scripts.start hint).
 * - `'fallback'` — nothing was found; the value is the 'static' placeholder
 *   guess, not a real finding.
 */
export type DetectSource = 'frostdeploy.json' | 'detected' | 'fallback';

/**
 * Result of `detectFramework` (server/src/services/detector-service.ts) —
 * frostdeploy.json overlaid onto the tree-detection guess, field by field,
 * with per-field provenance (`sources`) so the wizard can show an owner which
 * values came from their own config file vs. a guess. The UI that displays
 * `sources`/`configWarning` is a later task; this shape is fixed now so that
 * work can build against it.
 */
export interface DetectResult {
  framework: Framework;
  /**
   * What the project actually IS, independent of `framework` (QA F-13).
   *
   * `framework` cannot answer this: `FRAMEWORKS` has no entry for a plain node
   * worker or for python at all, so both fall onto the 'static' placeholder —
   * which is how the wizard came to report «Static site» for a repo whose
   * frostdeploy.json plainly said `runtime:'node', role:'worker'`. Derived the
   * same way `resolveDeployConfig` derives it at deploy time
   * (`file.runtime ?? kind-derived ?? tree guess`), so the wizard and the
   * deploy can never disagree about the project's type.
   */
  runtime: ServiceRuntime;
  /**
   * web = long-running server (gets a port and an address); worker =
   * background process, neither. `serviceEntrySchema` forbids a domain on a
   * worker, so the wizard must not offer one either.
   */
  role: ServiceRole;
  /** null when frostdeploy.json declares `build.command: null` (no build step) */
  buildCmd: string | null;
  startCmd: string | null;
  outputDir: string;
  /** Effective root dir detection ran against: user-supplied > file.rootDir > null */
  rootDir: string | null;
  /** Who decided each user-visible field */
  sources: {
    framework: DetectSource;
    runtime: DetectSource;
    role: DetectSource;
    buildCmd: DetectSource;
    startCmd: DetectSource;
    outputDir: DetectSource;
    rootDir: 'user' | 'frostdeploy.json' | null;
  };
  /** Set when frostdeploy.json exists but failed to parse/validate — detection still ran */
  configWarning: string | null;
  /** True when nothing was found (no manifest, no framework config) and 'static' is a placeholder */
  nothingDetected: boolean;
}
