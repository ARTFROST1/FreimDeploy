import type { Framework } from './project.js';

/** Language/process runtime a service's code runs under. */
export type ServiceRuntime = 'static' | 'node' | 'python';

/** web = long-running server (has a port/domain); worker = background process, neither. */
export type ServiceRole = 'web' | 'worker';

export type ServiceStatus = 'created' | 'active' | 'deploying' | 'error' | 'stopped';

/**
 * One deployable unit within a project (multiservice model, spec §4.1).
 * Subset of the DB `services` row — `serverId` is dropped (denormalized,
 * server-internal; services never move between servers on their own, and
 * a project's own `serverId` already covers it).
 */
export interface Service {
  id: string;
  projectId: string;
  /** Service key within the project, e.g. "app", "api", "worker". */
  name: string;
  runtime: ServiceRuntime;
  role: ServiceRole;
  rootDir: string | null;
  buildCmd: string | null;
  install: string;
  outputDir: string | null;
  startCmd: string | null;
  healthcheckPath: string;
  /** Allocated from the server's port range; null for runtime=static / role=worker. */
  port: number | null;
  serviceName: string;
  /** Additional address for this service; the project's primary service also gets <project>.<platform> + project-level domains. */
  domain: string | null;
  /** systemd MemoryMax, e.g. "512M" / "2G" (null = unlimited) */
  memMax: string | null;
  /** systemd CPUQuota, e.g. "50%" / "150%" (null = unlimited) */
  cpuQuota: string | null;
  limitNofile: number | null;
  extraPath: string | null;
  nodeVersion: string | null;
  pythonVersion: string | null;
  /**
   * Позиция сервиса в `services[]` файла `frostdeploy.json` — слепок
   * ФАЙЛОВОГО порядка, который деплой переписывает на каждом прогоне
   * (`ensureServiceRow`). От него зависит, кто у проекта primary
   * (`pickPrimaryOf` по строкам, отсортированным `serviceResolveOrder`), то
   * есть кому достаётся платформенный адрес.
   *
   * Объявлено здесь потому, что `toServiceDto` спредит всю строку и колонка
   * УЖЕ уезжала в ответ API, просто не была частью контракта (§9.6): панель
   * получала поле, о котором тип молчал, — а значит, любой её код читал его
   * через `as`.
   */
  sortOrder: number;
  status: ServiceStatus;
  createdAt: string;
  updatedAt: string;
}

/**
 * One repo-scan proposal for a not-yet-created service (detector-service.ts's
 * `detectProjectServices`, spec §10). Shaped like `Service`'s config fields
 * minus everything only assigned once a service actually exists (id, port,
 * serviceName, status, limits, ...) — the owner reviews/edits these in the
 * new-project wizard before anything is created.
 */
export interface DetectedService {
  /** Sanitized from the candidate directory name; 'app' for the repo root. */
  name: string;
  runtime: ServiceRuntime;
  role: ServiceRole;
  /** Path from the repo root to this service's directory; null = repo root itself. */
  rootDir: string | null;
  buildCmd: string | null;
  startCmd: string | null;
  outputDir: string | null;
  /** Node candidates only — absent for python. */
  framework?: Framework;
  /**
   * True when this entry came straight from `frostdeploy.json`'s `services[]`
   * (detectProjectServices' file-driven path) rather than the tree-scan
   * heuristics — the file is authoritative for its own declared fields, so
   * the wizard can skip second-guessing them.
   */
  fromConfig?: boolean;
}
