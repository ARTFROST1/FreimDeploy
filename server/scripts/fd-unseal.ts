/**
 * fd-unseal — the OFFLINE half of the backup key story (stage 8, task 4 —
 * docs/superpowers/plans/2026-08-16-backups-stage8-second-arm.md; spec §8.1,
 * §13.4). Runs on the owner's laptop (or any machine with node), never needs
 * the panel, restic or the network:
 *
 *   --gen-key
 *       Generate the owner keypair. Paste the PUBLIC key into the panel
 *       (Бэкапы → Ключ владельца); put the PRIVATE key in the password
 *       manager and nowhere else.
 *
 *   --unseal <file> --key <privateKeyHex>
 *       Open an FDSEAL1 blob (meta/repo-password.sealed,
 *       meta/backup-passphrase.sealed) — the plaintext goes to stdout.
 *
 *   --decrypt <file> --passphrase <p> --out <dir>
 *       Decrypt an FDBK1/FDBK2 offsite blob and write its files into <dir>
 *       (FDBK1 → data.db; FDBK2 → data.db, portal.db, portal.env, panel.env).
 *
 * This is exactly the "проверить бэкап, не подняв панель" tool §13.4 said
 * did not exist.
 *
 * NOT audited, and cannot be (QA F-26): this runs on the owner's laptop with no
 * data.db anywhere near it — there is no journal to write to. The events it
 * would describe are already recorded on the panel side, where the sealed blobs
 * are produced.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { BRAND_NAME } from '@fd/shared';
import { isMainModule } from '../src/lib/is-main-module.js';
import { generateSealKeypair, unseal } from '../src/lib/sealed-box.js';
import { decryptAnyBackup } from '../src/services/backup-crypto.js';

export type UnsealCommand =
  | { mode: 'gen-key' }
  | { mode: 'unseal'; file: string; key: string }
  | { mode: 'decrypt'; file: string; passphrase: string; out: string }
  | { mode: 'help' };

/** Pure argv parser — unit-tested; `main` below stays a thin shell. */
export function parseUnsealArgs(argv: string[]): UnsealCommand {
  const value = (name: string): string | undefined => {
    const idx = argv.indexOf(`--${name}`);
    const v = idx !== -1 ? argv[idx + 1] : undefined;
    return v && !v.startsWith('--') ? v : undefined;
  };

  if (argv.includes('--gen-key')) return { mode: 'gen-key' };

  const unsealFile = value('unseal');
  if (unsealFile) {
    const key = value('key');
    if (!key) throw new Error('--unseal needs --key <privateKeyHex>');
    return { mode: 'unseal', file: unsealFile, key };
  }

  const decryptFile = value('decrypt');
  if (decryptFile) {
    const passphrase = value('passphrase');
    const out = value('out');
    if (!passphrase || !out) throw new Error('--decrypt needs --passphrase and --out <dir>');
    return { mode: 'decrypt', file: decryptFile, passphrase, out };
  }

  return { mode: 'help' };
}

const USAGE = `fd-unseal — offline access to ${BRAND_NAME} backups (no panel, no network)

  fd-unseal --gen-key
  fd-unseal --unseal <file.sealed> --key <privateKeyHex>
  fd-unseal --decrypt <backup.db.enc> --passphrase <p> --out <dir>
`;

async function main(): Promise<void> {
  const cmd = parseUnsealArgs(process.argv.slice(2));

  switch (cmd.mode) {
    case 'gen-key': {
      const pair = generateSealKeypair();
      // stdout only — nothing here may end up in a log file by default.
      console.log(`public  key: ${pair.publicKeyHex}`);
      console.log(`private key: ${pair.privateKeyHex}`);
      console.log('');
      console.log('Публичный ключ — в панель (Бэкапы → Ключ владельца).');
      console.log(
        'Приватный ключ — ТОЛЬКО в менеджер паролей. Потеряете — распечатать будет нечем.',
      );
      return;
    }
    case 'unseal': {
      const plaintext = unseal(readFileSync(cmd.file), cmd.key);
      process.stdout.write(plaintext);
      process.stdout.write('\n');
      return;
    }
    case 'decrypt': {
      const { format, files } = await decryptAnyBackup(readFileSync(cmd.file), cmd.passphrase);
      mkdirSync(cmd.out, { recursive: true });
      for (const f of files) {
        // Names are validated by unpackCoreContainer (flat, no separators).
        writeFileSync(join(cmd.out, f.name), f.data, { mode: 0o600 });
      }
      console.log(
        `${format}: ${files.map((f) => `${f.name} (${f.data.length} B)`).join(', ')} → ${cmd.out}`,
      );
      return;
    }
    case 'help':
      console.log(USAGE);
      process.exitCode = 2;
  }
}

// Only run as a CLI when invoked directly, never when imported — importing
// this module for its parser tests must not execute it (same guard as
// fd-snapshot.ts).
if (isMainModule(import.meta.url)) {
  main().catch((err: unknown) => {
    console.error(`fd-unseal: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
