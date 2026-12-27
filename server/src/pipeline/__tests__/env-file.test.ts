import { describe, it, expect } from 'vitest';
import { renderEnvFile, escapeEnvValue } from '../env-file.js';

// AUDIT T3.12 — one renderer, correct for systemd EnvironmentFile AND dotenv.
describe('renderEnvFile', () => {
  it('renders KEY="value" lines with a trailing newline', () => {
    expect(renderEnvFile([{ key: 'A', value: '1' }])).toBe('A="1"\n');
  });

  it('placeholder when there are no vars', () => {
    expect(renderEnvFile([])).toBe('# no env vars\n');
  });

  it('escapes backslashes and double quotes', () => {
    // value = v"al\ue
    expect(renderEnvFile([{ key: 'SECRET_TOKEN', value: 'v"al\\ue' }])).toBe(
      'SECRET_TOKEN="v\\"al\\\\ue"\n',
    );
  });

  it('encodes embedded newlines as \\n so one var never splits into a broken line', () => {
    const out = renderEnvFile([{ key: 'MULTI', value: 'line1\nline2\r\nline3' }]);
    expect(out).toBe('MULTI="line1\\nline2\\nline3"\n');
    // Exactly one physical line (plus the trailing newline).
    expect(out.trimEnd().split('\n')).toHaveLength(1);
  });

  it('leaves $ and backticks literal (file is never shell-evaluated)', () => {
    expect(escapeEnvValue('$HOME `id`')).toBe('$HOME `id`');
  });

  it('rejects an invalid variable name', () => {
    expect(() => renderEnvFile([{ key: '1BAD', value: 'x' }])).toThrow(/Invalid env variable name/);
    expect(() => renderEnvFile([{ key: 'a b', value: 'x' }])).toThrow();
  });

  it('renders multiple vars each on its own line', () => {
    expect(
      renderEnvFile([
        { key: 'A', value: '1' },
        { key: 'B', value: '2' },
      ]),
    ).toBe('A="1"\nB="2"\n');
  });
});
