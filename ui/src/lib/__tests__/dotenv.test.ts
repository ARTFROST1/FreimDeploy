import { describe, it, expect } from 'vitest';
import { parseDotenv, serializeDotenv, type DotenvEntry } from '../dotenv';

describe('parseDotenv', () => {
  it('parses a simple KEY=value line', () => {
    expect(parseDotenv('API_URL=https://example.com')).toEqual([
      { key: 'API_URL', value: 'https://example.com' },
    ]);
  });

  it('is empty for an empty string', () => {
    expect(parseDotenv('')).toEqual([]);
  });

  it('skips blank lines and comment lines', () => {
    const text = ['# a comment', '', 'A=1', '  ', '   # indented comment', 'B=2'].join('\n');
    expect(parseDotenv(text)).toEqual([
      { key: 'A', value: '1' },
      { key: 'B', value: '2' },
    ]);
  });

  it('skips a line with no "="', () => {
    expect(parseDotenv('not a valid line\nA=1')).toEqual([{ key: 'A', value: '1' }]);
  });

  it('skips a line with an empty key', () => {
    expect(parseDotenv('=no-key\nA=1')).toEqual([{ key: 'A', value: '1' }]);
  });

  it('strips a leading "export "', () => {
    expect(parseDotenv('export A=1')).toEqual([{ key: 'A', value: '1' }]);
  });

  it('trims whitespace around an unquoted value', () => {
    expect(parseDotenv('A =  1  ')).toEqual([{ key: 'A', value: '1' }]);
  });

  it('unwraps a double-quoted value and unescapes \\n, \\r, \\", \\\\', () => {
    expect(parseDotenv('A="line1\\nline2\\r\\"quoted\\" back\\\\slash"')).toEqual([
      { key: 'A', value: 'line1\nline2\r"quoted" back\\slash' },
    ]);
  });

  it('unwraps a single-quoted value literally, with no escape processing', () => {
    expect(parseDotenv("A='raw \\n value'")).toEqual([{ key: 'A', value: 'raw \\n value' }]);
  });

  it('preserves a value containing "=" (only the FIRST "=" splits key from value)', () => {
    expect(parseDotenv('CONN_STR=host=localhost;port=5432')).toEqual([
      { key: 'CONN_STR', value: 'host=localhost;port=5432' },
    ]);
  });

  it("keeps every occurrence of a repeated key, in file order (last-wins is the caller's job)", () => {
    expect(parseDotenv('A=1\nA=2')).toEqual([
      { key: 'A', value: '1' },
      { key: 'A', value: '2' },
    ]);
  });

  it('parses an empty value as an empty string', () => {
    expect(parseDotenv('A=')).toEqual([{ key: 'A', value: '' }]);
  });

  it('handles CRLF and lone-CR line endings', () => {
    expect(parseDotenv('A=1\r\nB=2\rC=3')).toEqual([
      { key: 'A', value: '1' },
      { key: 'B', value: '2' },
      { key: 'C', value: '3' },
    ]);
  });
});

describe('serializeDotenv', () => {
  it('is an empty string for an empty list', () => {
    expect(serializeDotenv([])).toBe('');
  });

  it('writes a plain value bare, one line per entry, trailing newline', () => {
    const vars: DotenvEntry[] = [
      { key: 'A', value: '1' },
      { key: 'B', value: 'https://example.com' },
    ];
    expect(serializeDotenv(vars)).toBe('A=1\nB=https://example.com\n');
  });

  it('quotes a value with leading/trailing whitespace (would else be trimmed back on import)', () => {
    expect(serializeDotenv([{ key: 'A', value: '  hi  ' }])).toBe('A="  hi  "\n');
  });

  it('quotes and escapes a value containing a newline', () => {
    expect(serializeDotenv([{ key: 'A', value: 'line1\nline2' }])).toBe('A="line1\\nline2"\n');
  });

  it('quotes a value containing "#" (would else start a comment on re-parse)', () => {
    expect(serializeDotenv([{ key: 'A', value: 'a#b' }])).toBe('A="a#b"\n');
  });

  it('quotes a value that starts or ends with a quote character (else ambiguous with the wrapper on re-parse)', () => {
    expect(serializeDotenv([{ key: 'A', value: '"quoted"' }])).toBe('A="\\"quoted\\""\n');
    expect(serializeDotenv([{ key: 'B', value: "'single'" }])).toBe('B="\'single\'"\n');
  });

  it('does not quote an empty value', () => {
    expect(serializeDotenv([{ key: 'A', value: '' }])).toBe('A=\n');
  });

  it('round-trips every value parseDotenv can produce, including edge cases', () => {
    const originals = [
      'plain',
      '  padded  ',
      'line1\nline2\r\nline3',
      'has #hash',
      '"already quoted"',
      "'already single quoted'",
      'back\\slash',
      '',
      'a=b=c',
    ];
    const vars = originals.map((value, i) => ({ key: `K${i}`, value }));
    const roundTripped = parseDotenv(serializeDotenv(vars)).map((e) => e.value);
    expect(roundTripped).toEqual(originals);
  });
});
