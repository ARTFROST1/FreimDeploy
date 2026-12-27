import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import type { DbClient } from '@fd/db';
import { sanitizeToken, setupSchema } from '@fd/shared';
import { setEncryptedSetting, getGithubPat } from '../settings-service.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');
process.env.ENCRYPTION_KEY ??= '0123456789abcdef0123456789abcdef';

const PAT = 'github_pat_' + 'a'.repeat(82);

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

// A PAT pasted from a rich-text editor carried two trailing U+2028 characters.
// Node refuses to build an Authorization header from them and throws a
// ByteString error inside fetch, so EVERY GitHub call - framework detection,
// commit listing, deploys - died with an opaque 500 that named nothing.
describe('sanitizeToken', () => {
  it('strips the U+2028 line separators that broke every GitHub call', () => {
    expect(sanitizeToken(`${PAT}  `)).toBe(PAT);
  });

  it('strips ordinary paste damage: spaces, newlines, tabs, CR', () => {
    expect(sanitizeToken(`  ${PAT}\n`)).toBe(PAT);
    expect(sanitizeToken(`\t${PAT}\r\n`)).toBe(PAT);
  });

  it('strips invisible marks: NBSP, zero-width space, BOM', () => {
    expect(sanitizeToken(`﻿${PAT} ​`)).toBe(PAT);
  });

  it('removes junk in the middle too - a token never contains whitespace', () => {
    expect(sanitizeToken(`github_pat_ ${'a'.repeat(82)}`)).toBe(PAT);
  });

  it('leaves a clean token untouched', () => {
    expect(sanitizeToken(PAT)).toBe(PAT);
  });
});

describe('setupSchema.githubPat', () => {
  const parse = (githubPat?: string) =>
    setupSchema.safeParse({
      // Must satisfy ADMIN_PASSWORD_MIN (14) — this suite is about the PAT,
      // so keep the password comfortably valid.
      password: 'long-enough-operator-secret',
      setupToken: 'test-setup-token',
      ...(githubPat === undefined ? {} : { githubPat }),
      platformDomain: 'example.com',
    });

  it('accepts and cleans a token with trailing separators', () => {
    const result = parse(`${PAT}  `);
    expect(result.success).toBe(true);
    expect(result.success && result.data.githubPat).toBe(PAT);
  });

  it('still rejects something that is not a GitHub token', () => {
    expect(parse('not-a-token').success).toBe(false);
  });

  it('rejects a value that is only whitespace', () => {
    expect(parse('   \n').success).toBe(false);
  });

  // Спека 2026-09-06: GitHub стал необязательным в мастере — отсутствие поля
  // (githubPat: undefined) проходит, оставляя онбординг на потом.
  it('accepts the field being absent (githubPat: undefined)', () => {
    const result = parse(undefined);
    expect(result.success).toBe(true);
    expect(result.success && result.data.githubPat).toBeUndefined();
  });

  // Присланная ПУСТАЯ строка — не то же самое, что отсутствие поля: это
  // форма настроек (PUT /), шлющая '' для очистки токена, случайно попавшая
  // в мастер, или испорченный клиент. sanitizeToken('') остаётся '', и
  // min(1) внутри pipe должен по-прежнему её отвергать — иначе граница между
  // «токен не прислан» и «прислали мусор» стирается.
  it('still rejects an explicitly sent empty string, distinct from absence', () => {
    const result = parse('');
    expect(result.success).toBe(false);
  });
});

// Sanitising on save cannot rescue an install that already stored a broken
// token - those must recover on read, without the admin re-pasting anything.
describe('getGithubPat', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
  });

  it('cleans a token that was stored before sanitising existed', () => {
    setEncryptedSetting(db, 'github_pat', `${PAT}  `);
    expect(getGithubPat(db)).toBe(PAT);
  });

  it('returns undefined when nothing is stored', () => {
    expect(getGithubPat(db)).toBeUndefined();
  });

  it('returns undefined when the stored value is nothing but junk', () => {
    setEncryptedSetting(db, 'github_pat', '   \n');
    expect(getGithubPat(db)).toBeUndefined();
  });
});
