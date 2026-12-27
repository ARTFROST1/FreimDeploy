export interface SystemMetrics {
  cpu: {
    usage: number;
    cores: number;
  };
  memory: {
    used: number;
    total: number;
    percentage: number;
  };
  disk: {
    used: number;
    total: number;
    percentage: number;
  };
  uptime: number;
  nodeVersion: string;
  platform: string;
  /**
   * Версия установленного релиза платформы — `X.Y.Z`, `X.Y.Z-rc.N` либо
   * `dev` при запуске из исходников. Источник — файл `VERSION` в корне
   * релиза (`server/src/lib/app-version.ts`), тот же, из которого версию
   * читает CLI на хосте.
   */
  version: string;
}
