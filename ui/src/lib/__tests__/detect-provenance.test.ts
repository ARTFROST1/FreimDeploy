import { describe, it, expect } from 'vitest';
import {
  detectionBadges,
  prefillRootDir,
  shouldShowNothingDetectedHint,
  type DetectionFormSnapshot,
} from '../detect-provenance';
import type { DetectResult } from '@fd/shared';

function makeDetected(over: Partial<DetectResult> = {}): DetectResult {
  const { sources: sourcesOver, ...rest } = over;
  const sources: DetectResult['sources'] = {
    framework: 'detected',
    runtime: 'detected',
    role: 'detected',
    buildCmd: 'detected',
    startCmd: 'detected',
    outputDir: 'detected',
    rootDir: null,
    ...sourcesOver,
  };
  return {
    framework: 'astro-static',
    runtime: 'static',
    role: 'web',
    buildCmd: 'npm run build',
    startCmd: 'npm start',
    outputDir: 'dist',
    rootDir: null,
    configWarning: null,
    nothingDetected: false,
    ...rest,
    sources,
  };
}

function makeForm(over: Partial<DetectionFormSnapshot> = {}): DetectionFormSnapshot {
  return {
    framework: 'astro-static',
    buildCmd: 'npm run build',
    startCmd: 'npm start',
    rootDir: '',
    ...over,
  };
}

describe('detectionBadges', () => {
  it('no detection yet — nothing badged', () => {
    expect(detectionBadges(null, makeForm())).toEqual({
      framework: null,
      buildCmd: null,
      startCmd: null,
      rootDir: null,
    });
  });

  it('frostdeploy.json-sourced field matching the form gets the "file" badge', () => {
    const detected = makeDetected({ sources: { framework: 'frostdeploy.json' } as never });
    expect(detectionBadges(detected, makeForm()).framework).toBe('file');
  });

  it('heuristic-detected field matching the form gets the "auto" badge', () => {
    const detected = makeDetected({ sources: { buildCmd: 'detected' } as never });
    expect(detectionBadges(detected, makeForm()).buildCmd).toBe('auto');
  });

  it('a fallback (placeholder guess) is never badged, even if the form matches it', () => {
    const detected = makeDetected({
      framework: 'static',
      sources: { framework: 'fallback' } as never,
    });
    const form = makeForm({ framework: 'static' });
    expect(detectionBadges(detected, form).framework).toBeNull();
  });

  it('editing a field away from the detected value drops its badge', () => {
    const detected = makeDetected({ sources: { startCmd: 'frostdeploy.json' } as never });
    const form = makeForm({ startCmd: 'node server.js — edited by hand' });
    expect(detectionBadges(detected, form).startCmd).toBeNull();
  });

  it('a build command declared null by the file (no build step) still badges when the form agrees (empty)', () => {
    const detected = makeDetected({
      buildCmd: null,
      sources: { buildCmd: 'frostdeploy.json' } as never,
    });
    const form = makeForm({ buildCmd: '' });
    expect(detectionBadges(detected, form).buildCmd).toBe('file');
  });

  describe('rootDir', () => {
    it('badges "file" only when sources.rootDir is frostdeploy.json and the form still matches', () => {
      const detected = makeDetected({
        rootDir: 'apps/web',
        sources: { rootDir: 'frostdeploy.json' } as never,
      });
      expect(detectionBadges(detected, makeForm({ rootDir: 'apps/web' })).rootDir).toBe('file');
    });

    it('no badge when sources.rootDir is "user" (the wizard field itself drove detection)', () => {
      const detected = makeDetected({
        rootDir: 'apps/web',
        sources: { rootDir: 'user' } as never,
      });
      expect(detectionBadges(detected, makeForm({ rootDir: 'apps/web' })).rootDir).toBeNull();
    });

    it('no badge once the user edits rootDir away from the file value', () => {
      const detected = makeDetected({
        rootDir: 'apps/web',
        sources: { rootDir: 'frostdeploy.json' } as never,
      });
      expect(detectionBadges(detected, makeForm({ rootDir: 'apps/api' })).rootDir).toBeNull();
    });
  });
});

// Finding I-2: the panel updates via archive (ui/src/api/client.ts documents
// this posture), so the dist UI can run against an OLDER server whose
// /detect response predates `sources` entirely. Both functions must degrade
// gracefully — no badges / no prefill — rather than throw on
// `detected.sources.*` of an object that doesn't have `sources` at all.
describe('legacy /detect response (no `sources`, finding I-2)', () => {
  // Deliberately NOT built via makeDetected() — that helper always fills in
  // `sources`, which is exactly the field a legacy response is missing. Cast
  // through `unknown` since this shape is intentionally NOT a valid
  // DetectResult — that's the whole point of the regression.
  const legacyDetected = {
    framework: 'astro-static',
    buildCmd: 'npm run build',
    startCmd: 'npm start',
    outputDir: 'dist',
    rootDir: 'apps/web',
    configWarning: null,
    nothingDetected: false,
    // no `sources` key at all
  } as unknown as DetectResult;

  it('detectionBadges does not throw and returns no badges', () => {
    expect(() => detectionBadges(legacyDetected, makeForm())).not.toThrow();
    expect(detectionBadges(legacyDetected, makeForm())).toEqual({
      framework: null,
      buildCmd: null,
      startCmd: null,
      rootDir: null,
    });
  });

  it('prefillRootDir does not throw and never prefills', () => {
    expect(() => prefillRootDir(legacyDetected, '')).not.toThrow();
    expect(prefillRootDir(legacyDetected, '')).toBe('');
  });

  it('prefillRootDir still respects a value the user already typed', () => {
    expect(prefillRootDir(legacyDetected, 'already-typed')).toBe('already-typed');
  });
});

describe('prefillRootDir', () => {
  it('prefills from the file when the field is empty', () => {
    const detected = makeDetected({
      rootDir: 'apps/web',
      sources: { rootDir: 'frostdeploy.json' } as never,
    });
    expect(prefillRootDir(detected, '')).toBe('apps/web');
  });

  it('never overwrites a value the user already typed', () => {
    const detected = makeDetected({
      rootDir: 'apps/web',
      sources: { rootDir: 'frostdeploy.json' } as never,
    });
    expect(prefillRootDir(detected, 'already-typed')).toBe('already-typed');
  });

  it('leaves the field untouched when rootDir did not come from the file', () => {
    const detected = makeDetected({ rootDir: null, sources: { rootDir: null } as never });
    expect(prefillRootDir(detected, '')).toBe('');
  });
});

describe('shouldShowNothingDetectedHint', () => {
  const opts = { hasMultiServiceRows: false, singleServiceFromConfig: false };

  it('no detection yet — no hint', () => {
    expect(shouldShowNothingDetectedHint(null, opts)).toBe(false);
  });

  it('something was detected — no hint', () => {
    expect(shouldShowNothingDetectedHint(makeDetected({ nothingDetected: false }), opts)).toBe(
      false,
    );
  });

  it('nothing detected, no services either — shows the honest hint', () => {
    expect(shouldShowNothingDetectedHint(makeDetected({ nothingDetected: true }), opts)).toBe(true);
  });

  it('nothing detected but multi-service rows exist — suppressed (repo is configured via services[])', () => {
    const detected = makeDetected({ nothingDetected: true });
    expect(shouldShowNothingDetectedHint(detected, { ...opts, hasMultiServiceRows: true })).toBe(
      false,
    );
  });

  it('nothing detected but the single service came from frostdeploy.json — suppressed', () => {
    const detected = makeDetected({ nothingDetected: true });
    expect(
      shouldShowNothingDetectedHint(detected, { ...opts, singleServiceFromConfig: true }),
    ).toBe(false);
  });
});
