import { describe, it, expect } from 'vitest';
import { parseUnsealArgs } from '../../../scripts/fd-unseal.js';

/** Stage 8, task 4: the offline CLI's argv contract. */
describe('parseUnsealArgs', () => {
  it('--gen-key', () => {
    expect(parseUnsealArgs(['--gen-key'])).toEqual({ mode: 'gen-key' });
  });

  it('--unseal with --key', () => {
    expect(parseUnsealArgs(['--unseal', 'x.sealed', '--key', 'ab'.repeat(32)])).toEqual({
      mode: 'unseal',
      file: 'x.sealed',
      key: 'ab'.repeat(32),
    });
  });

  it('--unseal without --key throws', () => {
    expect(() => parseUnsealArgs(['--unseal', 'x.sealed'])).toThrow(/--key/);
  });

  it('--decrypt needs passphrase and out', () => {
    expect(parseUnsealArgs(['--decrypt', 'b.enc', '--passphrase', 'p', '--out', '/tmp/x'])).toEqual(
      { mode: 'decrypt', file: 'b.enc', passphrase: 'p', out: '/tmp/x' },
    );
    expect(() => parseUnsealArgs(['--decrypt', 'b.enc', '--passphrase', 'p'])).toThrow(/--out/);
  });

  it('no arguments → help', () => {
    expect(parseUnsealArgs([])).toEqual({ mode: 'help' });
  });

  it('a value that looks like a flag is not swallowed', () => {
    expect(() => parseUnsealArgs(['--unseal', '--key', 'k'])).not.toThrow(/--key .*needs/);
    expect(parseUnsealArgs(['--unseal', '--key'])).toEqual({ mode: 'help' });
  });
});
