import { eq } from 'drizzle-orm';
import type { DbClient } from '../db/client.js';
import { portalClients } from '../db/schema.js';

export interface PortalClient {
  id: string;
  email: string;
  passwordHash: string;
  frostdeployBaseUrl: string;
  frostdeployProjectId: string;
  frostdeployApiKeyEncrypted: string;
  githubPatEncrypted: string;
  repoOwner: string;
  repoName: string;
  branch: string;
  /** Подкаталог сайта в репозитории (монорепо) или null — сайт в корне.
   *  См. комментарий к колонке в db/schema.ts. */
  contentRoot: string | null;
  siteUrl: string;
  /** True while the client is still on an owner-issued password — see the
   *  column comment in db/schema.ts and middleware/password-gate.ts. */
  mustChangePassword: boolean;
  /** AES-GCM ciphertext of the base32 TOTP secret, or null if never set up.
   *  Present ≠ active: `totpEnabled` is the switch login reads. */
  totpSecret: string | null;
  totpEnabled: boolean;
}

export function getClientByEmail(db: DbClient, email: string): PortalClient | null {
  return db.select().from(portalClients).where(eq(portalClients.email, email)).get() ?? null;
}

export function getClientById(db: DbClient, id: string): PortalClient | null {
  return db.select().from(portalClients).where(eq(portalClients.id, id)).get() ?? null;
}
