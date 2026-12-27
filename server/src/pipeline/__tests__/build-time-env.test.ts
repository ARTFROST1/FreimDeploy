import { describe, it, expect } from 'vitest';
import { BUILD_EXPOSED_PREFIXES, buildExposedEnv } from '../deploy-pipeline.js';

// Unit coverage for the build-time env selector (plan Task 4). The security
// property under test: ONLY framework-public prefixes reach the build, because
// buildExposedEnv output becomes argv to sudo (build-user.ts:148) and runs
// alongside every transitive npm dependency (§4.3). A leak here is a secret in
// `ps` and in the journal, so the match must be exact.
describe('buildExposedEnv', () => {
  it('passes a var for every framework-public prefix', () => {
    for (const prefix of BUILD_EXPOSED_PREFIXES) {
      const key = `${prefix}SOMETHING`;
      expect(buildExposedEnv([{ key, value: 'v' }])).toEqual({ [key]: 'v' });
    }
  });

  it('drops bare secret-shaped keys', () => {
    const secrets = [
      { key: 'API_TOKEN', value: 's1' },
      { key: 'DATABASE_URL', value: 's2' },
      { key: 'TELEGRAM_BOT_TOKEN', value: 's3' },
    ];
    expect(buildExposedEnv(secrets)).toEqual({});
  });

  it('anchors the prefix at the start — MY_PUBLIC_X must NOT pass', () => {
    // The prefix has to be at the head of the key. A key that merely contains
    // "PUBLIC_" is not a framework-public var and could well be a secret.
    expect(buildExposedEnv([{ key: 'MY_PUBLIC_X', value: 'v' }])).toEqual({});
    expect(buildExposedEnv([{ key: 'XPUBLIC_X', value: 'v' }])).toEqual({});
  });

  it('is case-sensitive', () => {
    // Frameworks match the exact upper-case prefix; a lower-case lookalike is
    // not recognised as public and stays out of the build.
    expect(buildExposedEnv([{ key: 'public_x', value: 'v' }])).toEqual({});
    expect(buildExposedEnv([{ key: 'Vite_x', value: 'v' }])).toEqual({});
  });

  it('keeps public keys and drops secret keys from the same list', () => {
    const mixed = [
      { key: 'PUBLIC_CONTACT_ENDPOINT', value: 'https://formspree.io/f/x' },
      { key: 'VITE_API_URL', value: 'https://api.example.com' },
      { key: 'NEXT_PUBLIC_FLAG', value: 'on' },
      { key: 'GATSBY_ID', value: 'g' },
      { key: 'NUXT_PUBLIC_KEY', value: 'k' },
      { key: 'REACT_APP_MODE', value: 'prod' },
      { key: 'SECRET_BAR', value: 'nope' },
      { key: 'ENCRYPTION_KEY', value: 'nope' },
    ];
    expect(buildExposedEnv(mixed)).toEqual({
      PUBLIC_CONTACT_ENDPOINT: 'https://formspree.io/f/x',
      VITE_API_URL: 'https://api.example.com',
      NEXT_PUBLIC_FLAG: 'on',
      GATSBY_ID: 'g',
      NUXT_PUBLIC_KEY: 'k',
      REACT_APP_MODE: 'prod',
    });
  });

  it('returns {} for empty input', () => {
    expect(buildExposedEnv([])).toEqual({});
  });

  // The owner's explicit opt-in for keys no framework prefix covers (an API
  // base a build script reads by its own name). The panel warns that the value
  // becomes argv to sudo; nothing infers this flag.
  describe('buildExposed opt-in', () => {
    it('passes a NON-prefixed key when the flag is true', () => {
      expect(buildExposedEnv([{ key: 'APP_API_BASE', value: 'v', buildExposed: true }])).toEqual({
        APP_API_BASE: 'v',
      });
    });

    it('drops the same key when the flag is false or absent', () => {
      expect(buildExposedEnv([{ key: 'APP_API_BASE', value: 'v', buildExposed: false }])).toEqual(
        {},
      );
      expect(buildExposedEnv([{ key: 'APP_API_BASE', value: 'v' }])).toEqual({});
    });

    it('never suppresses a prefixed key — the two rules are OR, not AND', () => {
      // A public prefix with the box unticked is still public: the framework
      // bakes it in regardless, and dropping it is the empty-value bug the
      // prefix rule was added to fix.
      expect(buildExposedEnv([{ key: 'PUBLIC_X', value: 'v', buildExposed: false }])).toEqual({
        PUBLIC_X: 'v',
      });
    });

    it('only the flagged member of a mixed list gets through', () => {
      expect(
        buildExposedEnv([
          { key: 'APP_API_BASE', value: 'exposed', buildExposed: true },
          { key: 'DATABASE_URL', value: 'secret', buildExposed: false },
          { key: 'SESSION_SECRET', value: 'secret' },
        ]),
      ).toEqual({ APP_API_BASE: 'exposed' });
    });
  });
});
