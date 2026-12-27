export type ServerStatus = 'provisioning' | 'online' | 'unreachable' | 'disabled';

export interface Server {
  id: string;
  name: string;
  host: string;
  sshPort: number;
  sshUser: string;
  sshKeyId: string | null;
  /** null on legacy servers until the owner verifies the host identity. */
  sshHostPublicKey?: string | null;
  sshHostFingerprint?: string | null;
  sshHostKeyVerifiedAt?: string | null;
  publicIp: string | null;
  /**
   * Домен платформы ЭТОГО сервера (PLT-F22): из него выводятся адреса его
   * проектов, `<проект>.<домен>`. `null` — своего нет, берётся общая настройка
   * `platform_domain`. Требует своей wildcard-записи A на этот сервер.
   */
  platformDomain: string | null;
  status: ServerStatus;
  lastSeenAt: string | null;
  /**
   * Ownership profile — see doc/V2-PLAN.md §13. 'guest' is retired
   * (2026-08-13): kept only for pre-existing rows, no new guest servers.
   */
  profile: 'owner' | 'guest';
  /** Foreign control panel detected by the scanner, if any */
  detectedPanel: string | null;
  /** Last read-only scan (JSON-serialized ServerScan), if scanned */
  lastScan: string | null;
  portRangeStart: number;
  portRangeEnd: number;
  /** true = control plane runs on this host; LocalExecutor instead of SSH */
  isLocal: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SshKey {
  id: string;
  name: string;
  publicKey: string;
  createdAt: string;
}

export interface Client {
  id: string;
  name: string;
  contact: string | null;
  createdAt: string;
}
