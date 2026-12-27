/** One `KEY=value` pair parsed from (or about to be written to) .env text. */
export interface DotenvEntry {
  key: string;
  value: string;
}

const EXPORT_PREFIX_RE = /^export\s+/;

/**
 * Parse .env-formatted text into key/value entries, in file order —
 * duplicates included as-is; the caller (`applyDotenvImport` in
 * `env-scope.ts`) resolves last-wins, same as a real dotenv loader. Comments
 * (`#...`) and blank lines are skipped. A bare `export KEY=value`
 * (shell-sourceable dotenv) is accepted like any other line. Values may be
 * double-quoted (`\n`/`\r`/`\"`/`\\` unescaped), single-quoted (literal, no
 * escaping — standard dotenv), or bare (surrounding whitespace trimmed).
 * Lines without an `=` are skipped, not errors — real .env files in the wild
 * occasionally carry stray blank/garbage lines.
 */
export function parseDotenv(text: string): DotenvEntry[] {
  const entries: DotenvEntry[] = [];

  for (const rawLine of text.split(/\r\n|\r|\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const withoutExport = line.replace(EXPORT_PREFIX_RE, '');
    const eq = withoutExport.indexOf('=');
    if (eq === -1) continue;

    const key = withoutExport.slice(0, eq).trim();
    if (!key) continue;

    entries.push({ key, value: parseDotenvValue(withoutExport.slice(eq + 1)) });
  }

  return entries;
}

function parseDotenvValue(raw: string): string {
  const trimmed = raw.trim();
  const isDouble = trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"');
  const isSingle = trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'");
  if (!isDouble && !isSingle) return trimmed;

  const inner = trimmed.slice(1, -1);
  if (isSingle) return inner; // single quotes: literal, no escape processing

  return inner.replace(/\\(n|r|"|\\)/g, (_, c: string) => {
    if (c === 'n') return '\n';
    if (c === 'r') return '\r';
    return c; // \" -> ", \\ -> \
  });
}

/**
 * Build .env text from key/value rows — the inverse of `parseDotenv`,
 * round-trip safe for values `parseDotenv` itself produced. A value gets
 * double-quoted (with `\`/newline/`\"` escaped) when writing it bare would
 * change its meaning on the next parse: leading/trailing whitespace (silently
 * trimmed), a newline, a `#` (would start a comment), or a leading/trailing
 * quote character (would be mistaken for the wrapper on re-parse). Anything
 * else — the overwhelming majority of real values — is written bare.
 */
export function serializeDotenv(vars: DotenvEntry[]): string {
  if (vars.length === 0) return '';
  return vars.map((v) => `${v.key}=${serializeDotenvValue(v.value)}`).join('\n') + '\n';
}

function needsQuoting(value: string): boolean {
  if (value === '') return false;
  if (value !== value.trim()) return true;
  if (value.includes('\n') || value.includes('\r') || value.includes('#')) return true;
  if (value.startsWith('"') || value.endsWith('"')) return true;
  if (value.startsWith("'") || value.endsWith("'")) return true;
  return false;
}

function serializeDotenvValue(value: string): string {
  if (!needsQuoting(value)) return value;
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/"/g, '\\"');
  return `"${escaped}"`;
}

/** Trigger a browser download of `content` as a file named `filename`. */
export function downloadDotenvFile(filename: string, content: string): void {
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
