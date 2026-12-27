/**
 * Usage:
 *   printf '%s' '{"password":"...","frostdeployApiKey":"...","githubPat":"..."}' | \
 *     pnpm --filter @fd/client-portal run provision -- \
 *     --email client@example.com --secrets-stdin \
 *     --frostdeploy-base-url https://panel.example.com \
 *     --frostdeploy-project-id abcd1234 --secrets-stdin \
 *     --repo-owner acme --repo-name demo --branch main \
 *     --site-url https://demo.example.com [--content-root website]
 *
 * `--content-root` — подкаталог сайта в монорепе (rootDir web-сервиса из
 * frostdeploy.json, например `website` у Les-Mubles); опускай для сайта в
 * корне репозитория.
 *
 * Requires PORTAL_ENCRYPTION_KEY and DATABASE_PATH in the environment (same as `dev`/`start`).
 *
 * WHY `--secrets-stdin`. A process's argv is world-readable on Linux
 * (`ps aux`, `/proc/<pid>/cmdline`). Password, portal API key and GitHub PAT
 * therefore travel together in one JSON document over stdin and are never
 * accepted as command-line arguments.
 *
 * Note the `printf '%s'` above rather than `echo`: it avoids shell-dependent
 * escape handling in a secrets document.
 *
 * Thin CLI wrapper: all insert logic lives in provisionClient (services/provision-service.ts),
 * shared with the loopback admin API (POST /admin/clients) so both entry points behave identically —
 * including the ≥12-character password policy, which is enforced in the service precisely because
 * this script never sees the route's zod schema.
 */
import { createDb } from '../src/db/client.js';
import {
  provisionClient,
  assertContentSchemaExists,
  ContentSchemaMissingError,
} from '../src/services/provision-service.js';
import { WeakPasswordError } from '../src/lib/password-policy.js';

function optionalArg(name: string): string | undefined {
  const idx = process.argv.indexOf(`--${name}`);
  const value = idx !== -1 ? process.argv[idx + 1] : undefined;
  return value && !value.startsWith('--') ? value : undefined;
}

function requireArg(name: string): string {
  const value = optionalArg(name);
  if (!value) throw new Error(`Missing required --${name}`);
  return value;
}

function hasFlag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

/** Reads the whole of stdin as a utf-8 string, minus one trailing newline. */
async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  }
  return Buffer.concat(chunks)
    .toString('utf8')
    .replace(/\r?\n$/, '');
}

async function readSecretsFromStdin(): Promise<{
  frostdeployApiKey: string;
  githubPat: string;
  password: string;
}> {
  const raw = await readStdin();
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error('--secrets-stdin expects JSON on stdin');
  }
  const secrets = value as Record<string, unknown>;
  if (typeof secrets.frostdeployApiKey !== 'string' || !secrets.frostdeployApiKey) {
    throw new Error('--secrets-stdin JSON is missing frostdeployApiKey');
  }
  if (typeof secrets.githubPat !== 'string' || !secrets.githubPat) {
    throw new Error('--secrets-stdin JSON is missing githubPat');
  }
  if (typeof secrets.password !== 'string' || !secrets.password) {
    throw new Error('--secrets-stdin JSON is missing password');
  }
  return {
    frostdeployApiKey: secrets.frostdeployApiKey,
    githubPat: secrets.githubPat,
    password: secrets.password,
  };
}

async function main(): Promise<void> {
  const encryptionKey = process.env.PORTAL_ENCRYPTION_KEY;
  if (!encryptionKey) throw new Error('PORTAL_ENCRYPTION_KEY environment variable is not set');

  const email = requireArg('email');
  const frostdeployBaseUrl = requireArg('frostdeploy-base-url');
  const frostdeployProjectId = requireArg('frostdeploy-project-id');
  if (!hasFlag('secrets-stdin')) {
    throw new Error(
      'Missing --secrets-stdin: API keys and PATs are not accepted in argv (use JSON on stdin)',
    );
  }
  const repoOwner = requireArg('repo-owner');
  const repoName = requireArg('repo-name');
  const siteUrl = requireArg('site-url');
  const branch = optionalArg('branch') ?? 'main';
  const contentRoot = optionalArg('content-root') ?? null;
  // Read last, so a missing/typo'd flag fails before we sit waiting on a pipe
  // nobody is going to write to.
  if (hasFlag('password-stdin')) {
    throw new Error(
      '--password-stdin cannot be combined with --secrets-stdin; include password in the JSON payload',
    );
  }
  const { frostdeployApiKey, githubPat, password } = await readSecretsFromStdin();

  const dbPath = process.env.DATABASE_PATH || './portal.db';
  const { db, sqlite } = createDb(dbPath);

  try {
    // §5.3(б): тот же предполётный GET, что и на пути из панели — иначе
    // аварийный CLI остаётся единственным способом завести клиента сайту,
    // у которого нет `content.schema.json`.
    await assertContentSchemaExists({ githubPat, repoOwner, repoName, branch, contentRoot });
    const inserted = await provisionClient(db, encryptionKey, {
      email,
      password,
      frostdeployBaseUrl,
      frostdeployProjectId,
      frostdeployApiKey,
      githubPat,
      repoOwner,
      repoName,
      branch,
      contentRoot,
      siteUrl,
    });
    console.log(`Provisioned client ${inserted.email} -> id ${inserted.id}`);
    console.log(
      'This password is one-shot: the client must change it at first login before they can edit anything.',
    );
  } finally {
    sqlite.close();
  }
}

main().catch((err: unknown) => {
  if (err instanceof WeakPasswordError) {
    console.error(`Password rejected: ${err.message}`);
  } else if (err instanceof ContentSchemaMissingError) {
    console.error(err.message);
  } else {
    console.error(err instanceof Error ? err.message : err);
  }
  process.exitCode = 1;
});
