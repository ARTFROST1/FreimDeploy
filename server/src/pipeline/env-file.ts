/**
 * Single source of truth for rendering a project's environment into a
 * double-quoted `.env` file (AUDIT T3.12 — previously two near-duplicate
 * renderers that escaped only `\` and `"`).
 *
 * The output must be valid for BOTH consumers we target:
 *   - systemd `EnvironmentFile=` (owner deploys) — read directly by systemd,
 *     which applies C-style unescaping inside double quotes;
 *   - dotenv / Vite / Astro (guest builds) — parsed, not shell-evaluated.
 *
 * We escape `\` and `"`, and encode CR/LF as the two-character `\n` sequence —
 * an embedded real newline would otherwise split one value into a second,
 * malformed line (the actual "breaks the .env" bug). We deliberately do NOT
 * escape `$` or backticks: the file is never evaluated by a shell (writeFile
 * writes it verbatim; systemd/dotenv read it), and escaping `$` would corrupt
 * the value under systemd's own unescaping.
 */

const VALID_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function escapeEnvValue(value: string): string {
  return value
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('\r\n', '\\n')
    .replaceAll('\n', '\\n')
    .replaceAll('\r', '\\n');
}

export function renderEnvFile(vars: Array<{ key: string; value: string }>): string {
  if (vars.length === 0) return '# no env vars\n';
  return (
    vars
      .map((v) => {
        if (!VALID_KEY.test(v.key)) {
          throw new Error(`Invalid env variable name: ${v.key}`);
        }
        return `${v.key}="${escapeEnvValue(v.value)}"`;
      })
      .join('\n') + '\n'
  );
}
