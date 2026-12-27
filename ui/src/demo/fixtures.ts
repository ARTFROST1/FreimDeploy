/**
 * Витринный (demo) режим панели — данные.
 *
 * Всё, что здесь лежит, существует только в памяти вкладки браузера: нет
 * сервера, нет БД, нет сети. `install.ts` подменяет `window.fetch` (и
 * `window.EventSource`) и раздаёт эти фикстуры в конверте `ApiResult` из
 * `@fd/shared` — страницы не знают, что бэкенда нет.
 *
 * Типизировано по `@fd/shared`, чтобы `tsc` ловил расхождение фикстуры с
 * реальным контрактом API как ошибку, а не как сюрприз в браузере.
 *
 * Витрина — вымышленные проекты под `freimdeploy.dev` (landing/shop/
 * studio-site/docs/blog/atlas). Никаких настоящих клиентских сайтов, доменов
 * или IP: это единственный источник данных для скриншотов публичного
 * README, поэтому здесь нарочно нет ничего, что жалко «слить» в паблик.
 */
import { BRAND_NAME, permissionsForRole } from '@fd/shared';

import type {
  Project,
  ProjectStatus,
  Domain,
  Service,
  EnvVariable,
  Deployment,
  DeployStatus,
  TriggeredBy,
  Server,
  ServerStatus,
  ServerScan,
  SnapshotInfo,
  BackupRun,
  BackupJobView,
  BackupHealthSummary,
  RestoreRun,
  RestoreFailure,
  TrafficStats,
  CertificateInfo,
  ManagedDatabase,
  GithubAppStatus,
  GithubAppRepo,
  PanelUser,
  AuditEntry,
  CurrentUser,
  SelfUpdateBlockedReason,
  SelfUpdateRun,
  SelfUpdateStatus,
} from '@fd/shared';
import type { ScreenshotStatus } from '@/lib/screenshot';

/* ────────────────────────────── время ──────────────────────────────── */

const NOW = Date.now();

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/**
 * Сдвиг времени суток для событий «N дней назад».
 *
 * Без него всё, что задано как `iso(-N * DAY)`, приходится ровно на текущее
 * время суток — и в списке деплоев висит столбик одинаковых «13:39», по
 * которому сразу видно, что данные синтетические. Это уезжает в скриншоты
 * публичного README, поэтому важно.
 *
 * Считается от НОМЕРА СУТОК, а не от самого смещения: у одного деплоя
 * `startedAt: iso(-9*DAY)` и `finishedAt: iso(-9*DAY + 18_000)` должны
 * получить один и тот же сдвиг, иначе финиш окажется раньше старта.
 *
 * Сдвиг всегда в прошлое (0…−7 ч): событие не может подъехать ближе к
 * «сейчас» и случайно заехать в семидневное окно тайла «Успешность».
 * Сутки −1 не трогаем — там время ещё показывается как «N ч назад».
 */
function dayPhase(offsetMs: number): number {
  const dayIndex = Math.floor(offsetMs / DAY);
  if (dayIndex > -2) return 0;
  const n = Math.abs(dayIndex);
  // 1…7 часов, а не 0…7: нулевой сдвиг вернул бы ровно текущее время суток —
  // ту самую примету синтетики, ради которой всё это и считается.
  return -((1 + ((n * 5) % 7)) * HOUR + ((n * 23) % 60) * MIN);
}

/** ISO-строка через `offsetMs` от момента запуска демо (отрицательное — в прошлом). */
export function iso(offsetMs: number): string {
  return new Date(NOW + offsetMs + dayPhase(offsetMs)).toISOString();
}

/** Детерминированный 40-символьный hex «коммит-хеш» из строки-затравки — без ручного набора хеша на каждый коммит витрины. */
function sha(seed: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < seed.length; i++) {
    const ch = seed.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const hex = (n: number) => (n >>> 0).toString(16).padStart(8, '0');
  return (
    hex(h1) +
    hex(h2) +
    hex(h1 ^ (h2 >>> 0)) +
    hex((h1 + h2) >>> 0) +
    hex((h2 - h1) >>> 0)
  ).slice(0, 40);
}

/* ────────────────────────────── платформа ──────────────────────────── */

/**
 * Домен платформы для АВТО-адресов (`<project>.<PLATFORM_DOMAIN>`) — служебный
 * и умышленно отдельный от `freimdeploy.dev`, чтобы автоматический адрес
 * проекта не совпадал буква в букву с его же красивым кастомным доменом
 * (`landing.freimdeploy.dev`) — как и на настоящей платформе, это два разных
 * адреса.
 */
export const PLATFORM_DOMAIN = 'fdrun.dev';
export const PANEL_DOMAIN = `panel.${PLATFORM_DOMAIN}`;
export const PORTAL_DOMAIN = `cms.${PLATFORM_DOMAIN}`;
/** Витринный бренд-домен — под ним живут все показанные в скриншотах сайты. */
export const SHOWCASE_DOMAIN = 'freimdeploy.dev';
/** IP серверов — только документационный диапазон RFC 5737 (TEST-NET-2/3), не боевые адреса. */
export const LOCAL_SERVER_IP = '203.0.113.10';
export const REMOTE_SERVER_IP = '198.51.100.20';

/* ────────────────────────────── серверы ────────────────────────────── */

export const SRV_LOCAL = 'srv-fra-1';
export const SRV_REMOTE = 'srv-ams-1';

export const servers: Server[] = [
  {
    id: SRV_LOCAL,
    name: 'fra-1',
    host: LOCAL_SERVER_IP,
    sshPort: 22,
    sshUser: 'frostdeploy',
    sshKeyId: 'key-fra-1',
    publicIp: LOCAL_SERVER_IP,
    // Панельный сервер живёт на общей настройке — своего домена ему не задают.
    platformDomain: null,
    status: 'online' as ServerStatus,
    lastSeenAt: iso(-2 * MIN),
    profile: 'owner',
    detectedPanel: null,
    lastScan: null,
    portRangeStart: 4300,
    portRangeEnd: 4999,
    isLocal: true,
    createdAt: iso(-120 * DAY),
    updatedAt: iso(-2 * MIN),
  },
  {
    id: SRV_REMOTE,
    name: 'ams-1',
    host: REMOTE_SERVER_IP,
    sshPort: 22,
    sshUser: 'frostdeploy',
    sshKeyId: 'key-ams-1',
    publicIp: REMOTE_SERVER_IP,
    // Второй сервер — со СВОИМ доменом: демо показывает ровно тот случай,
    // ради которого колонка и заведена (PLT-F22).
    platformDomain: 'ams.example.dev',
    status: 'online' as ServerStatus,
    lastSeenAt: iso(-5 * MIN),
    profile: 'owner',
    detectedPanel: null,
    lastScan: null,
    portRangeStart: 4300,
    portRangeEnd: 4999,
    isLocal: false,
    createdAt: iso(-58 * DAY),
    updatedAt: iso(-5 * MIN),
  },
];

export const serverScans: Record<string, ServerScan> = {
  [SRV_LOCAL]: {
    scannedAt: iso(-2 * DAY),
    os: { pretty: 'Ubuntu 22.04.4 LTS', systemd: true },
    ports: [
      { address: '0.0.0.0', port: 80, process: 'caddy' },
      { address: '0.0.0.0', port: 443, process: 'caddy' },
      { address: '127.0.0.1', port: 9000, process: 'node' },
    ],
    webServer: { kind: 'caddy', version: '2.8.4', owns80: true, owns443: true },
    firewall: { kind: 'ufw', active: true, summary: '22,80,443/tcp разрешены' },
    controlPanel: { kind: 'none', evidence: [] },
    tooling: {
      node: 'v22.11.0',
      npm: '10.9.0',
      pnpm: '9.15.0',
      git: '2.43.0',
      rsync: '3.2.7',
      curl: '7.81.0',
    },
    users: [
      { name: 'fd-landing', home: '/home/fd-landing' },
      { name: 'fd-shop', home: '/home/fd-shop' },
      { name: 'fd-studio-site', home: '/home/fd-studio-site' },
      { name: 'fd-docs', home: '/home/fd-docs' },
    ],
    sudo: { nonInteractive: true },
    managedByUs: true,
    recommendation: {
      profile: 'owner',
      ownerBlocked: false,
      reasons: [`Сервер под управлением ${BRAND_NAME}, чужих сервисов не обнаружено.`],
    },
  },
  [SRV_REMOTE]: {
    scannedAt: iso(-5 * DAY),
    os: { pretty: 'Ubuntu 22.04.4 LTS', systemd: true },
    ports: [
      { address: '0.0.0.0', port: 80, process: 'caddy' },
      { address: '0.0.0.0', port: 443, process: 'caddy' },
    ],
    webServer: { kind: 'caddy', version: '2.8.4', owns80: true, owns443: true },
    firewall: { kind: 'ufw', active: true, summary: '22,80,443/tcp разрешены' },
    controlPanel: { kind: 'none', evidence: [] },
    tooling: {
      node: 'v22.11.0',
      npm: '10.9.0',
      pnpm: '9.15.0',
      git: '2.43.0',
      rsync: '3.2.7',
      curl: '7.81.0',
    },
    users: [
      { name: 'fd-blog', home: '/home/fd-blog' },
      { name: 'fd-atlas', home: '/home/fd-atlas' },
    ],
    sudo: { nonInteractive: true },
    managedByUs: true,
    recommendation: {
      profile: 'owner',
      ownerBlocked: false,
      reasons: [`Сервер под управлением ${BRAND_NAME}, чужих сервисов не обнаружено.`],
    },
  },
};

/* ────────────────────────────── проекты ────────────────────────────── */

export const PRJ_LANDING = 'landing';
export const PRJ_SHOP = 'shop';
export const PRJ_STUDIO = 'studio-site';
export const PRJ_DOCS = 'docs';
export const PRJ_BLOG = 'blog';
export const PRJ_ATLAS = 'atlas';

export const projects: Project[] = [
  {
    id: PRJ_LANDING,
    name: 'landing',
    serverId: SRV_LOCAL,
    clientId: null,
    repoUrl: 'https://github.com/freimdeploy-showcase/landing',
    branch: 'main',
    domain: `landing.${SHOWCASE_DOMAIN}`,
    kind: 'static',
    runtime: 'systemd',
    appRuntime: 'static',
    role: 'web',
    port: null,
    framework: 'astro-static',
    buildCmd: 'pnpm build',
    startCmd: null,
    outputDir: 'dist',
    rootDir: null,
    baseDir: '/srv/frostdeploy/sites/landing',
    deployTarget: null,
    serviceName: 'fd-landing',
    currentSha: sha('landing-1'),
    caddyExtra: null,
    extraPath: null,
    unixUser: 'fd-landing',
    runUser: null,
    limitNofile: null,
    memMax: null,
    cpuQuota: null,
    hasPortalAccess: true,
    autoDeploy: false,
    autoDeployBranch: null,
    hasWebhookSecret: false,
    status: 'active' as ProjectStatus,
    createdAt: iso(-90 * DAY),
    updatedAt: iso(-17 * MIN),
  },
  {
    id: PRJ_SHOP,
    name: 'shop',
    serverId: SRV_LOCAL,
    clientId: null,
    repoUrl: 'https://github.com/freimdeploy-showcase/shop',
    branch: 'main',
    domain: `shop.${SHOWCASE_DOMAIN}`,
    kind: 'node',
    runtime: 'systemd',
    appRuntime: 'node',
    role: 'web',
    port: 4301,
    framework: 'nextjs',
    buildCmd: 'pnpm build',
    startCmd: 'pnpm start',
    outputDir: '.next',
    rootDir: null,
    baseDir: '/srv/frostdeploy/sites/shop',
    deployTarget: null,
    serviceName: 'fd-shop',
    currentSha: sha('shop-1'),
    caddyExtra: null,
    extraPath: null,
    unixUser: 'fd-shop',
    runUser: null,
    limitNofile: null,
    memMax: '512M',
    cpuQuota: '100%',
    hasPortalAccess: false,
    autoDeploy: false,
    autoDeployBranch: null,
    hasWebhookSecret: false,
    status: 'active' as ProjectStatus,
    createdAt: iso(-70 * DAY),
    updatedAt: iso(-2 * MIN),
  },
  {
    id: PRJ_STUDIO,
    name: 'studio-site',
    serverId: SRV_LOCAL,
    clientId: null,
    repoUrl: 'https://github.com/freimdeploy-showcase/studio-site',
    branch: 'main',
    domain: `studio.${SHOWCASE_DOMAIN}`,
    kind: 'static',
    runtime: 'systemd',
    appRuntime: 'static',
    role: 'web',
    port: null,
    framework: 'astro-static',
    buildCmd: 'pnpm build',
    startCmd: null,
    outputDir: 'dist',
    rootDir: null,
    baseDir: '/srv/frostdeploy/sites/studio-site',
    deployTarget: null,
    serviceName: 'fd-studio-site',
    currentSha: sha('studio-1'),
    caddyExtra: null,
    extraPath: null,
    unixUser: 'fd-studio-site',
    runUser: null,
    limitNofile: null,
    memMax: null,
    cpuQuota: null,
    hasPortalAccess: true,
    autoDeploy: false,
    autoDeployBranch: null,
    hasWebhookSecret: false,
    status: 'active' as ProjectStatus,
    createdAt: iso(-52 * DAY),
    updatedAt: iso(-62 * MIN),
  },
  {
    id: PRJ_DOCS,
    name: 'docs',
    serverId: SRV_LOCAL,
    clientId: null,
    repoUrl: 'https://github.com/freimdeploy-showcase/docs',
    branch: 'main',
    domain: `docs.${SHOWCASE_DOMAIN}`,
    kind: 'static',
    runtime: 'systemd',
    appRuntime: 'static',
    role: 'web',
    port: null,
    framework: 'astro-static',
    buildCmd: 'pnpm build',
    startCmd: null,
    outputDir: 'dist',
    rootDir: null,
    baseDir: '/srv/frostdeploy/sites/docs',
    deployTarget: null,
    serviceName: 'fd-docs',
    currentSha: sha('docs-1'),
    caddyExtra: null,
    extraPath: null,
    unixUser: 'fd-docs',
    runUser: null,
    limitNofile: null,
    memMax: null,
    cpuQuota: null,
    hasPortalAccess: false,
    autoDeploy: false,
    autoDeployBranch: null,
    hasWebhookSecret: false,
    status: 'active' as ProjectStatus,
    createdAt: iso(-140 * DAY),
    updatedAt: iso(-3 * HOUR),
  },
  {
    id: PRJ_BLOG,
    name: 'blog',
    serverId: SRV_REMOTE,
    clientId: null,
    repoUrl: 'https://github.com/freimdeploy-showcase/blog',
    branch: 'main',
    domain: `blog.${SHOWCASE_DOMAIN}`,
    kind: 'static',
    runtime: 'systemd',
    appRuntime: 'static',
    role: 'web',
    port: null,
    framework: 'astro-static',
    buildCmd: 'pnpm build',
    startCmd: null,
    outputDir: 'dist',
    rootDir: null,
    baseDir: '/srv/frostdeploy/sites/blog',
    deployTarget: null,
    serviceName: 'fd-blog',
    currentSha: sha('blog-1'),
    caddyExtra: null,
    extraPath: null,
    unixUser: 'fd-blog',
    runUser: null,
    limitNofile: null,
    memMax: null,
    cpuQuota: null,
    hasPortalAccess: false,
    autoDeploy: false,
    autoDeployBranch: null,
    hasWebhookSecret: false,
    status: 'active' as ProjectStatus,
    createdAt: iso(-200 * DAY),
    updatedAt: iso(-26 * HOUR),
  },
  {
    id: PRJ_ATLAS,
    name: 'atlas',
    serverId: SRV_REMOTE,
    clientId: null,
    repoUrl: 'https://github.com/freimdeploy-showcase/atlas',
    branch: 'main',
    domain: `atlas.${SHOWCASE_DOMAIN}`,
    kind: 'node',
    runtime: 'systemd',
    appRuntime: 'node',
    role: 'web',
    port: 4301,
    framework: 'nextjs',
    buildCmd: 'pnpm build',
    startCmd: 'pnpm start',
    outputDir: '.next',
    rootDir: 'app',
    baseDir: '/srv/frostdeploy/sites/atlas',
    deployTarget: null,
    serviceName: 'fd-atlas',
    currentSha: sha('atlas-1'),
    caddyExtra: null,
    extraPath: null,
    unixUser: 'fd-atlas',
    runUser: null,
    limitNofile: null,
    memMax: '1G',
    cpuQuota: '150%',
    hasPortalAccess: false,
    autoDeploy: false,
    autoDeployBranch: null,
    hasWebhookSecret: false,
    status: 'active' as ProjectStatus,
    createdAt: iso(-38 * DAY),
    updatedAt: iso(-32 * MIN),
  },
];

/* ────────────────────────────── сервисы ────────────────────────────── */

export const services: Record<string, Service[]> = {
  [PRJ_LANDING]: [
    {
      id: 'svc-landing-app',
      projectId: PRJ_LANDING,
      name: 'app',
      runtime: 'static',
      role: 'web',
      rootDir: null,
      buildCmd: 'pnpm build',
      install: 'pnpm install --frozen-lockfile',
      outputDir: 'dist',
      startCmd: null,
      healthcheckPath: '/',
      port: null,
      serviceName: 'fd-landing',
      sortOrder: 0,
      domain: `landing.${SHOWCASE_DOMAIN}`,
      memMax: null,
      cpuQuota: null,
      limitNofile: null,
      extraPath: null,
      nodeVersion: null,
      pythonVersion: null,
      status: 'active',
      createdAt: iso(-90 * DAY),
      updatedAt: iso(-17 * MIN),
    },
  ],
  [PRJ_SHOP]: [
    {
      id: 'svc-shop-app',
      projectId: PRJ_SHOP,
      name: 'app',
      runtime: 'node',
      role: 'web',
      rootDir: null,
      buildCmd: 'pnpm build',
      install: 'pnpm install --frozen-lockfile',
      outputDir: '.next',
      startCmd: 'pnpm start',
      healthcheckPath: '/api/health',
      port: 4301,
      serviceName: 'fd-shop',
      sortOrder: 0,
      domain: `shop.${SHOWCASE_DOMAIN}`,
      memMax: '512M',
      cpuQuota: '100%',
      limitNofile: null,
      extraPath: null,
      nodeVersion: '22',
      pythonVersion: null,
      status: 'active',
      createdAt: iso(-70 * DAY),
      updatedAt: iso(-2 * MIN),
    },
  ],
  [PRJ_STUDIO]: [
    {
      id: 'svc-studio-app',
      projectId: PRJ_STUDIO,
      name: 'app',
      runtime: 'static',
      role: 'web',
      rootDir: null,
      buildCmd: 'pnpm build',
      install: 'pnpm install --frozen-lockfile',
      outputDir: 'dist',
      startCmd: null,
      healthcheckPath: '/',
      port: null,
      serviceName: 'fd-studio-site',
      sortOrder: 0,
      domain: `studio.${SHOWCASE_DOMAIN}`,
      memMax: null,
      cpuQuota: null,
      limitNofile: null,
      extraPath: null,
      nodeVersion: null,
      pythonVersion: null,
      status: 'active',
      createdAt: iso(-52 * DAY),
      updatedAt: iso(-62 * MIN),
    },
  ],
  [PRJ_DOCS]: [
    {
      id: 'svc-docs-app',
      projectId: PRJ_DOCS,
      name: 'app',
      runtime: 'static',
      role: 'web',
      rootDir: null,
      buildCmd: 'pnpm build',
      install: 'pnpm install --frozen-lockfile',
      outputDir: 'dist',
      startCmd: null,
      healthcheckPath: '/',
      port: null,
      serviceName: 'fd-docs',
      sortOrder: 0,
      domain: `docs.${SHOWCASE_DOMAIN}`,
      memMax: null,
      cpuQuota: null,
      limitNofile: null,
      extraPath: null,
      nodeVersion: null,
      pythonVersion: null,
      status: 'active',
      createdAt: iso(-140 * DAY),
      updatedAt: iso(-3 * HOUR),
    },
  ],
  [PRJ_BLOG]: [
    {
      id: 'svc-blog-app',
      projectId: PRJ_BLOG,
      name: 'app',
      runtime: 'static',
      role: 'web',
      rootDir: null,
      buildCmd: 'pnpm build',
      install: 'pnpm install --frozen-lockfile',
      outputDir: 'dist',
      startCmd: null,
      healthcheckPath: '/',
      port: null,
      serviceName: 'fd-blog',
      sortOrder: 0,
      domain: `blog.${SHOWCASE_DOMAIN}`,
      memMax: null,
      cpuQuota: null,
      limitNofile: null,
      extraPath: null,
      nodeVersion: null,
      pythonVersion: null,
      status: 'active',
      createdAt: iso(-200 * DAY),
      updatedAt: iso(-26 * HOUR),
    },
  ],
  [PRJ_ATLAS]: [
    {
      id: 'svc-atlas-app',
      projectId: PRJ_ATLAS,
      name: 'app',
      runtime: 'node',
      role: 'web',
      rootDir: 'app',
      buildCmd: 'pnpm build',
      install: 'pnpm install --frozen-lockfile',
      outputDir: '.next',
      startCmd: 'pnpm start',
      healthcheckPath: '/api/health',
      port: 4301,
      serviceName: 'fd-atlas-app',
      sortOrder: 0,
      domain: `atlas.${SHOWCASE_DOMAIN}`,
      memMax: '512M',
      cpuQuota: '100%',
      limitNofile: null,
      extraPath: null,
      nodeVersion: '22',
      pythonVersion: null,
      status: 'active',
      createdAt: iso(-38 * DAY),
      updatedAt: iso(-32 * MIN),
    },
    {
      id: 'svc-atlas-bot',
      projectId: PRJ_ATLAS,
      name: 'bot',
      runtime: 'python',
      role: 'worker',
      rootDir: 'bot',
      buildCmd: null,
      install: 'pip install -r requirements.txt',
      outputDir: null,
      startCmd: 'python -m bot.main',
      healthcheckPath: '/',
      port: null,
      serviceName: 'fd-atlas-bot',
      sortOrder: 1,
      domain: null,
      memMax: '256M',
      cpuQuota: '50%',
      limitNofile: null,
      extraPath: null,
      nodeVersion: null,
      pythonVersion: '3.12',
      status: 'active',
      createdAt: iso(-38 * DAY),
      updatedAt: iso(-32 * MIN),
    },
    {
      id: 'svc-atlas-worker',
      projectId: PRJ_ATLAS,
      name: 'worker',
      runtime: 'node',
      role: 'worker',
      rootDir: 'worker',
      buildCmd: 'pnpm build',
      install: 'pnpm install --frozen-lockfile',
      outputDir: null,
      startCmd: 'node dist/index.js',
      healthcheckPath: '/',
      port: null,
      serviceName: 'fd-atlas-worker',
      sortOrder: 2,
      domain: null,
      memMax: '256M',
      cpuQuota: '50%',
      limitNofile: null,
      extraPath: null,
      nodeVersion: '22',
      pythonVersion: null,
      status: 'active',
      createdAt: iso(-38 * DAY),
      updatedAt: iso(-32 * MIN),
    },
  ],
};

/* ────────────────────────────── домены ─────────────────────────────── */

export const domains: Record<string, Domain[]> = {
  [PRJ_LANDING]: [
    {
      id: 'dom-landing',
      projectId: PRJ_LANDING,
      domain: `landing.${SHOWCASE_DOMAIN}`,
      isPrimary: true,
      sslStatus: 'active',
      verifiedAt: iso(-88 * DAY),
      createdAt: iso(-90 * DAY),
      updatedAt: iso(-88 * DAY),
    },
  ],
  [PRJ_SHOP]: [
    {
      id: 'dom-shop',
      projectId: PRJ_SHOP,
      domain: `shop.${SHOWCASE_DOMAIN}`,
      isPrimary: true,
      sslStatus: 'active',
      verifiedAt: iso(-69 * DAY),
      createdAt: iso(-70 * DAY),
      updatedAt: iso(-69 * DAY),
    },
  ],
  [PRJ_STUDIO]: [
    {
      id: 'dom-studio',
      projectId: PRJ_STUDIO,
      domain: `studio.${SHOWCASE_DOMAIN}`,
      isPrimary: true,
      sslStatus: 'active',
      verifiedAt: iso(-51 * DAY),
      createdAt: iso(-52 * DAY),
      updatedAt: iso(-51 * DAY),
    },
  ],
  [PRJ_DOCS]: [
    {
      id: 'dom-docs',
      projectId: PRJ_DOCS,
      domain: `docs.${SHOWCASE_DOMAIN}`,
      isPrimary: true,
      sslStatus: 'active',
      verifiedAt: iso(-138 * DAY),
      createdAt: iso(-140 * DAY),
      updatedAt: iso(-138 * DAY),
    },
  ],
  [PRJ_BLOG]: [
    {
      id: 'dom-blog',
      projectId: PRJ_BLOG,
      domain: `blog.${SHOWCASE_DOMAIN}`,
      isPrimary: true,
      sslStatus: 'active',
      verifiedAt: iso(-198 * DAY),
      createdAt: iso(-200 * DAY),
      updatedAt: iso(-198 * DAY),
    },
  ],
  [PRJ_ATLAS]: [
    {
      id: 'dom-atlas',
      projectId: PRJ_ATLAS,
      domain: `atlas.${SHOWCASE_DOMAIN}`,
      isPrimary: true,
      sslStatus: 'active',
      verifiedAt: iso(-37 * DAY),
      createdAt: iso(-38 * DAY),
      updatedAt: iso(-37 * DAY),
    },
  ],
};

/* ──────────────────────────── env-переменные ───────────────────────── */

export const envVars: Record<string, EnvVariable[]> = {
  [PRJ_LANDING]: [
    {
      id: 'env-landing-1',
      projectId: PRJ_LANDING,
      serviceId: null,
      key: 'PUBLIC_SITE_NAME',
      value: 'Landing',
      isSecret: false,
      buildExposed: true,
      createdAt: iso(-90 * DAY),
      updatedAt: iso(-90 * DAY),
    },
    {
      id: 'env-landing-2',
      projectId: PRJ_LANDING,
      serviceId: null,
      key: 'CMS_API_KEY',
      value: '••••••••',
      isSecret: true,
      buildExposed: false,
      createdAt: iso(-60 * DAY),
      updatedAt: iso(-60 * DAY),
    },
  ],
  [PRJ_SHOP]: [
    {
      id: 'env-shop-1',
      projectId: PRJ_SHOP,
      serviceId: null,
      key: 'STRIPE_SECRET_KEY',
      value: '••••••••',
      isSecret: true,
      buildExposed: false,
      createdAt: iso(-70 * DAY),
      updatedAt: iso(-70 * DAY),
    },
    {
      id: 'env-shop-2',
      projectId: PRJ_SHOP,
      serviceId: null,
      key: 'NEXT_PUBLIC_SITE_URL',
      value: `https://shop.${SHOWCASE_DOMAIN}`,
      isSecret: false,
      buildExposed: true,
      createdAt: iso(-70 * DAY),
      updatedAt: iso(-70 * DAY),
    },
    {
      id: 'env-shop-3',
      projectId: PRJ_SHOP,
      serviceId: null,
      key: 'NODE_ENV',
      value: 'production',
      isSecret: false,
      buildExposed: true,
      createdAt: iso(-70 * DAY),
      updatedAt: iso(-70 * DAY),
    },
  ],
  [PRJ_STUDIO]: [
    {
      id: 'env-studio-1',
      projectId: PRJ_STUDIO,
      serviceId: null,
      key: 'PUBLIC_CONTACT_EMAIL',
      value: 'hello@freimdeploy.dev',
      isSecret: false,
      buildExposed: true,
      createdAt: iso(-52 * DAY),
      updatedAt: iso(-52 * DAY),
    },
  ],
  [PRJ_DOCS]: [
    {
      id: 'env-docs-1',
      projectId: PRJ_DOCS,
      serviceId: null,
      key: 'ALGOLIA_SEARCH_KEY',
      value: '••••••••',
      isSecret: true,
      buildExposed: false,
      createdAt: iso(-140 * DAY),
      updatedAt: iso(-140 * DAY),
    },
  ],
  [PRJ_BLOG]: [
    {
      id: 'env-blog-1',
      projectId: PRJ_BLOG,
      serviceId: null,
      key: 'PUBLIC_GA_ID',
      value: 'G-DEMO12345',
      isSecret: false,
      buildExposed: true,
      createdAt: iso(-200 * DAY),
      updatedAt: iso(-200 * DAY),
    },
  ],
  [PRJ_ATLAS]: [
    {
      id: 'env-atlas-1',
      projectId: PRJ_ATLAS,
      serviceId: null,
      key: 'DATABASE_URL',
      value: '••••••••',
      isSecret: true,
      buildExposed: false,
      createdAt: iso(-38 * DAY),
      updatedAt: iso(-38 * DAY),
    },
    {
      id: 'env-atlas-2',
      projectId: PRJ_ATLAS,
      serviceId: 'svc-atlas-bot',
      key: 'TELEGRAM_BOT_TOKEN',
      value: '••••••••',
      isSecret: true,
      buildExposed: false,
      createdAt: iso(-38 * DAY),
      updatedAt: iso(-38 * DAY),
    },
  ],
};

/* ─────────────────────────────── деплои ────────────────────────────── */

let deployCounter = 0;
function depId(prefix: string): string {
  deployCounter += 1;
  return `dep-${prefix}-${deployCounter}`;
}

function log(lines: string[]): string {
  return lines.join('\n');
}

/**
 * Собирает правдоподобный лог одиночного сервиса: `==>`-заголовки, что видит
 * `historicalDeployStepStrip` (ui/src/lib/deploy-steps.ts) и
 * `parseHistoricalLogs` (ui/src/pages/deploy-console.tsx),
 * плюс содержательные строки между ними — не просто «шаг начался/закончился».
 */
function buildLog(opts: {
  start: string; // 'HH:MM:SS'
  repo: string;
  branch: string;
  sha: string;
  install: string;
  buildCmd: string | null;
  buildLines: string[];
  projectId: string;
  restartLine: string;
  restartExtra?: string;
  healthcheckPath: string;
}): string {
  const [h, m, s] = opts.start.split(':').map(Number) as [number, number, number];
  let cursor = h * 3600 + m * 60 + s;
  const lines: string[] = [];
  const stamp = (text: string) => {
    const hh = Math.floor(cursor / 3600) % 24;
    const mm = Math.floor((cursor % 3600) / 60);
    const ss = cursor % 60;
    const pad = (n: number) => String(n).padStart(2, '0');
    lines.push(`[${pad(hh)}:${pad(mm)}:${pad(ss)}] ${text}`);
  };
  stamp('==> Fetch');
  cursor += 1;
  stamp(`Клонирование ${opts.repo}@${opts.branch}…`);
  cursor += 1;
  stamp('==> Checkout');
  cursor += 1;
  stamp(`Переключение на ${opts.sha.slice(0, 7)}`);
  cursor += 1;
  stamp('==> Install');
  cursor += 1;
  stamp(`$ ${opts.install}`);
  cursor += 12;
  stamp('Progress: resolved 214, reused 208, downloaded 6, added 214, done');
  cursor += 1;
  if (opts.buildCmd) {
    stamp('==> Build');
    cursor += 1;
    stamp(`$ ${opts.buildCmd}`);
    cursor += 3;
    for (const line of opts.buildLines) {
      stamp(line);
      cursor += 1;
    }
  } else {
    stamp('==> Build');
    cursor += 1;
    stamp('(пропущено — статический сайт без сборки)');
  }
  cursor += 1;
  stamp('==> Sync');
  cursor += 1;
  stamp(
    `rsync -a --delete releases/${opts.sha.slice(0, 7)}/ /srv/frostdeploy/sites/${opts.projectId}/current/`,
  );
  cursor += 1;
  stamp('sent 1.8M bytes  received 412 bytes  912.40K bytes/sec');
  cursor += 1;
  stamp('==> Restart');
  cursor += 1;
  stamp(opts.restartLine);
  if (opts.restartExtra) {
    cursor += 1;
    stamp(opts.restartExtra);
  }
  cursor += 1;
  stamp('==> Healthcheck');
  cursor += 1;
  stamp(`GET ${opts.healthcheckPath} → 200 OK`);
  cursor += 1;
  stamp('Деплой завершён успешно');
  return log(lines);
}

/* — landing (Astro, static) — */

const LANDING_SUCCESS_LOG = buildLog({
  start: '12:00:01',
  repo: 'https://github.com/freimdeploy-showcase/landing',
  branch: 'main',
  sha: sha('landing-1'),
  install: 'pnpm install --frozen-lockfile',
  buildCmd: 'pnpm build',
  buildLines: ['[build] output target: static', '✓ Completed in 2.1s', '8 page(s) built in 2.94s'],
  projectId: PRJ_LANDING,
  restartLine: 'systemctl reload caddy',
  healthcheckPath: '/',
});

const LANDING_OLD_LOG = log([
  '[09:14:01] ==> Fetch',
  '[09:14:02] ==> Checkout',
  '[09:14:02] ==> Install',
  '[09:14:15] ==> Build',
  '[09:14:18] 8 page(s) built in 2.6s',
  '[09:14:18] ==> Sync',
  '[09:14:19] ==> Restart',
  '[09:14:19] systemctl reload caddy',
  '[09:14:20] ==> Healthcheck',
  '[09:14:20] GET / → 200 OK',
  '[09:14:20] Деплой завершён успешно',
]);

const LANDING_FAILED_LOG = log([
  '[18:02:01] ==> Fetch',
  '[18:02:02] ==> Checkout',
  '[18:02:02] ==> Install',
  '[18:02:14] ==> Build',
  '[18:02:14] $ pnpm build',
  '[18:02:19] [ERROR] Astro: не найден файл src/pages/contacts.astro, указанный в sitemap.config.ts',
  '[18:02:19] Сборка прервана с кодом 1',
]);

/* — shop (Next.js) — */

const SHOP_SUCCESS_LOG = buildLog({
  start: '14:20:01',
  repo: 'https://github.com/freimdeploy-showcase/shop',
  branch: 'main',
  sha: sha('shop-1'),
  install: 'pnpm install --frozen-lockfile',
  buildCmd: 'pnpm build',
  buildLines: [
    '▲ Next.js 15.0.3',
    '✓ Compiled successfully in 18.4s',
    'Route (app)                              Size     First Load JS',
    '┌ ○ /                                     5.4 kB        101 kB',
    '├ ○ /catalog                              8.1 kB        104 kB',
    '└ ƒ /api/health                           0 B             0 B',
  ],
  projectId: PRJ_SHOP,
  restartLine: 'systemctl restart fd-shop.service',
  restartExtra: '● fd-shop.service — active (running)',
  healthcheckPath: '/api/health',
});

const SHOP_OLD_LOG = log([
  '[08:00:01] ==> Fetch',
  '[08:00:02] ==> Checkout',
  '[08:00:02] ==> Install',
  '[08:00:24] ==> Build',
  '[08:00:24] $ pnpm build',
  '[08:00:52] ✓ Compiled successfully in 22.1s',
  '[08:00:55] ==> Sync',
  '[08:00:56] ==> Restart',
  '[08:00:56] systemctl restart fd-shop.service',
  '[08:00:58] ==> Healthcheck',
  '[08:00:59] GET /api/health → 200 OK',
  '[08:00:59] Деплой завершён успешно',
]);

const SHOP_FAILED_LOG = log([
  '[11:41:01] ==> Fetch',
  '[11:41:02] ==> Checkout',
  '[11:41:02] ==> Install',
  '[11:41:19] ==> Build',
  '[11:41:19] $ pnpm build',
  "[11:41:37] Type error: Property 'discountCode' does not exist on type 'CartState'.",
  '[11:41:37]   app/checkout/page.tsx:42:19',
  '[11:41:37] Сборка прервана с кодом 1',
]);

/* — studio-site (Astro, static) — */

const STUDIO_SUCCESS_LOG = buildLog({
  start: '10:05:01',
  repo: 'https://github.com/freimdeploy-showcase/studio-site',
  branch: 'main',
  sha: sha('studio-1'),
  install: 'pnpm install --frozen-lockfile',
  buildCmd: 'pnpm build',
  buildLines: ['[build] output target: static', '✓ Completed in 3.4s', '14 page(s) built in 4.02s'],
  projectId: PRJ_STUDIO,
  restartLine: 'systemctl reload caddy',
  healthcheckPath: '/',
});

const STUDIO_OLD_LOG = log([
  '[16:30:01] ==> Fetch',
  '[16:30:02] ==> Checkout',
  '[16:30:02] ==> Install',
  '[16:30:16] ==> Build',
  '[16:30:20] 13 page(s) built in 3.8s',
  '[16:30:20] ==> Sync',
  '[16:30:21] ==> Restart',
  '[16:30:21] systemctl reload caddy',
  '[16:30:22] ==> Healthcheck',
  '[16:30:22] GET / → 200 OK',
  '[16:30:22] Деплой завершён успешно',
]);

/* — docs (Astro/Starlight, static) — */

const DOCS_SUCCESS_LOG = buildLog({
  start: '09:00:01',
  repo: 'https://github.com/freimdeploy-showcase/docs',
  branch: 'main',
  sha: sha('docs-1'),
  install: 'pnpm install --frozen-lockfile',
  buildCmd: 'pnpm build',
  buildLines: [
    '[content] Syncing content',
    '[build] output target: static',
    '✓ Completed in 6.8s',
    '46 page(s) built in 7.21s',
  ],
  projectId: PRJ_DOCS,
  restartLine: 'systemctl reload caddy',
  healthcheckPath: '/',
});

const DOCS_OLD_LOG = log([
  '[13:12:01] ==> Fetch',
  '[13:12:02] ==> Checkout',
  '[13:12:02] ==> Install',
  '[13:12:19] ==> Build',
  '[13:12:26] 45 page(s) built in 6.9s',
  '[13:12:26] ==> Sync',
  '[13:12:27] ==> Restart',
  '[13:12:27] systemctl reload caddy',
  '[13:12:28] ==> Healthcheck',
  '[13:12:28] GET / → 200 OK',
  '[13:12:28] Деплой завершён успешно',
]);

const DOCS_FAILED_LOG = log([
  '[07:55:01] ==> Fetch',
  '[07:55:02] ==> Checkout',
  '[07:55:02] ==> Install',
  '[07:55:20] ==> Build',
  '[07:55:20] $ pnpm build',
  '[07:55:24] [ERROR] Starlight: конфликт версий пакета @astrojs/starlight',
  '[07:55:24] Сборка прервана с кодом 1',
]);

/* — blog (Astro, static) — */

const BLOG_SUCCESS_LOG = buildLog({
  start: '11:15:01',
  repo: 'https://github.com/freimdeploy-showcase/blog',
  branch: 'main',
  sha: sha('blog-1'),
  install: 'pnpm install --frozen-lockfile',
  buildCmd: 'pnpm build',
  buildLines: ['[build] output target: static', '✓ Completed in 4.0s', '27 page(s) built in 4.86s'],
  projectId: PRJ_BLOG,
  restartLine: 'systemctl reload caddy',
  healthcheckPath: '/',
});

const BLOG_OLD_LOG = log([
  '[15:40:01] ==> Fetch',
  '[15:40:02] ==> Checkout',
  '[15:40:02] ==> Install',
  '[15:40:18] ==> Build',
  '[15:40:22] 24 page(s) built in 4.4s',
  '[15:40:22] ==> Sync',
  '[15:40:23] ==> Restart',
  '[15:40:23] systemctl reload caddy',
  '[15:40:24] ==> Healthcheck',
  '[15:40:24] GET / → 200 OK',
  '[15:40:24] Деплой завершён успешно',
]);

/* — atlas (многосервисный: app/bot/worker) — */

const ATLAS_SUCCESS_LOG = log([
  '[12:00:01] ==> Fetch',
  '[12:00:02] Клонирование https://github.com/freimdeploy-showcase/atlas@main…',
  '[12:00:02] ==> Checkout',
  '[12:00:02] [app] ==> Install',
  '[12:00:02] [app] $ pnpm install --frozen-lockfile',
  '[12:00:19] [app] ==> Build',
  '[12:00:19] [app] $ pnpm build',
  '[12:00:41] [app] ▲ Next.js 15.0.3',
  '[12:00:41] [app] ✓ Compiled successfully in 21.7s',
  '[12:00:42] [app] ==> Restart',
  '[12:00:42] [app] systemctl restart fd-atlas-app.service',
  '[12:00:44] [app] ==> Healthcheck',
  '[12:00:44] [app] GET /api/health → 200 OK',
  '[12:00:44] [bot] ==> Install',
  '[12:00:44] [bot] $ pip install -r requirements.txt',
  '[12:00:58] [bot] Successfully installed aiogram-3.13.1 aiohttp-3.10.11 pydantic-2.9.2 (+9 more)',
  '[12:00:58] [bot] ==> Restart',
  '[12:00:58] [bot] systemctl restart fd-atlas-bot.service',
  '[12:00:59] [bot] ==> Healthcheck',
  '[12:00:59] [bot] GET / → 200 OK',
  '[12:00:59] [worker] ==> Install',
  '[12:00:59] [worker] $ pnpm install --frozen-lockfile',
  '[12:01:12] [worker] ==> Build',
  '[12:01:12] [worker] $ pnpm build',
  '[12:01:15] [worker] dist/index.js  38.2kb',
  '[12:01:15] [worker] ⚡ Done in 310ms',
  '[12:01:15] [worker] ==> Restart',
  '[12:01:15] [worker] systemctl restart fd-atlas-worker.service',
  '[12:01:20] [worker] ==> Healthcheck',
  '[12:01:20] [worker] GET / → 200 OK',
  '[12:01:20] Деплой завершён успешно',
]);

const ATLAS_FAILED_LOG = log([
  '[10:00:01] ==> Fetch',
  '[10:00:02] Клонирование https://github.com/freimdeploy-showcase/atlas@main…',
  '[10:00:02] ==> Checkout',
  '[10:00:02] [app] ==> Install',
  '[10:00:20] [app] ==> Build',
  '[10:00:41] [app] ==> Restart',
  '[10:00:43] [app] ==> Healthcheck',
  '[10:00:44] [app] GET /api/health → 200 OK',
  '[10:00:44] [bot] ==> Install',
  '[10:00:58] [bot] $ pip install -r requirements.txt',
  '[10:00:58] [bot] Successfully installed aiogram-3.13.1 aiohttp-3.10.11 pydantic-2.9.2 (+9 more)',
  '[10:00:58] [bot] ==> Restart',
  '[10:00:58] [bot] systemctl restart fd-atlas-bot.service',
  '[10:00:59] [bot] ==> Healthcheck',
  '[10:00:59] [bot] Healthcheck не прошёл: / → connection refused (3 попытки)',
  '[10:01:00] Сервис «bot» не прошёл healthcheck — деплой остановлен',
]);

export const deployments: Record<string, Deployment[]> = {
  [PRJ_LANDING]: [
    {
      id: depId('landing'),
      projectId: PRJ_LANDING,
      commitSha: sha('landing-1'),
      commitMsg: 'fix: поправлена адаптивность hero-блока на мобильных',
      status: 'success' as DeployStatus,
      logs: LANDING_SUCCESS_LOG,
      durationMs: 34_000,
      error: null,
      triggeredBy: 'manual' as TriggeredBy,
      startedAt: iso(-17 * MIN),
      finishedAt: iso(-17 * MIN + 34_000),
      createdAt: iso(-17 * MIN),
    },
    {
      id: depId('landing'),
      projectId: PRJ_LANDING,
      commitSha: sha('landing-2'),
      commitMsg: 'feat: добавлена секция отзывов клиентов',
      status: 'success' as DeployStatus,
      logs: LANDING_OLD_LOG,
      durationMs: 31_000,
      error: null,
      triggeredBy: 'webhook' as TriggeredBy,
      startedAt: iso(-2 * DAY),
      finishedAt: iso(-2 * DAY + 31_000),
      createdAt: iso(-2 * DAY),
    },
    {
      id: depId('landing'),
      projectId: PRJ_LANDING,
      commitSha: sha('landing-3'),
      commitMsg: 'chore: обновление зависимостей astro',
      status: 'failed' as DeployStatus,
      logs: LANDING_FAILED_LOG,
      durationMs: 18_000,
      error: 'Сборка завершилась с кодом 1 (см. лог)',
      triggeredBy: 'manual' as TriggeredBy,
      startedAt: iso(-9 * DAY),
      finishedAt: iso(-9 * DAY + 18_000),
      createdAt: iso(-9 * DAY),
    },
    {
      id: depId('landing'),
      projectId: PRJ_LANDING,
      commitSha: sha('landing-4'),
      commitMsg: 'SEO: og-теги на карточках услуг',
      status: 'success' as DeployStatus,
      logs: LANDING_OLD_LOG,
      durationMs: 29_000,
      error: null,
      triggeredBy: 'manual' as TriggeredBy,
      startedAt: iso(-9 * DAY),
      finishedAt: iso(-9 * DAY + 29_000),
      createdAt: iso(-9 * DAY),
    },
    {
      id: depId('landing'),
      projectId: PRJ_LANDING,
      commitSha: sha('landing-5'),
      commitMsg: 'docs: обновлён README',
      status: 'cancelled' as DeployStatus,
      logs: log([
        '[07:00:01] ==> Fetch',
        '[07:00:02] ==> Checkout',
        '[07:00:03] Деплой отменён владельцем',
      ]),
      durationMs: 5_000,
      error: null,
      triggeredBy: 'manual' as TriggeredBy,
      startedAt: iso(-16 * DAY),
      finishedAt: iso(-16 * DAY + 5_000),
      createdAt: iso(-16 * DAY),
    },
  ],
  [PRJ_SHOP]: [
    {
      id: depId('shop'),
      projectId: PRJ_SHOP,
      commitSha: sha('shop-1'),
      commitMsg: 'fix: поправлен расчёт скидки в корзине',
      status: 'success' as DeployStatus,
      logs: SHOP_SUCCESS_LOG,
      durationMs: 52_000,
      error: null,
      triggeredBy: 'manual' as TriggeredBy,
      startedAt: iso(-2 * MIN),
      finishedAt: iso(-2 * MIN + 52_000),
      createdAt: iso(-2 * MIN),
    },
    {
      id: depId('shop'),
      projectId: PRJ_SHOP,
      commitSha: sha('shop-2'),
      commitMsg: 'feat: фильтр по цене в каталоге',
      status: 'success' as DeployStatus,
      logs: SHOP_OLD_LOG,
      durationMs: 58_000,
      error: null,
      triggeredBy: 'webhook' as TriggeredBy,
      startedAt: iso(-3 * HOUR),
      finishedAt: iso(-3 * HOUR + 58_000),
      createdAt: iso(-3 * HOUR),
    },
    {
      id: depId('shop'),
      projectId: PRJ_SHOP,
      commitSha: sha('shop-3'),
      commitMsg: 'perf: ленивая загрузка изображений товара',
      status: 'success' as DeployStatus,
      logs: SHOP_OLD_LOG,
      durationMs: 49_000,
      error: null,
      triggeredBy: 'cli' as TriggeredBy,
      startedAt: iso(-1 * DAY),
      finishedAt: iso(-1 * DAY + 49_000),
      createdAt: iso(-1 * DAY),
    },
    {
      id: depId('shop'),
      projectId: PRJ_SHOP,
      commitSha: sha('shop-4'),
      commitMsg: 'feat: интеграция с новым провайдером оплаты',
      status: 'failed' as DeployStatus,
      logs: SHOP_FAILED_LOG,
      durationMs: 37_000,
      error: 'Сборка завершилась с кодом 1 (см. лог)',
      triggeredBy: 'manual' as TriggeredBy,
      startedAt: iso(-11 * DAY),
      finishedAt: iso(-11 * DAY + 37_000),
      createdAt: iso(-11 * DAY),
    },
    {
      id: depId('shop'),
      projectId: PRJ_SHOP,
      commitSha: sha('shop-5'),
      commitMsg: 'chore: обновил зависимости',
      status: 'success' as DeployStatus,
      logs: SHOP_OLD_LOG,
      durationMs: 61_000,
      error: null,
      triggeredBy: 'manual' as TriggeredBy,
      startedAt: iso(-10 * DAY),
      finishedAt: iso(-10 * DAY + 61_000),
      createdAt: iso(-10 * DAY),
    },
  ],
  [PRJ_STUDIO]: [
    {
      id: depId('studio'),
      projectId: PRJ_STUDIO,
      commitSha: sha('studio-1'),
      commitMsg: 'feat: обновлена галерея проектов',
      status: 'success' as DeployStatus,
      logs: STUDIO_SUCCESS_LOG,
      durationMs: 33_000,
      error: null,
      triggeredBy: 'manual' as TriggeredBy,
      startedAt: iso(-62 * MIN),
      finishedAt: iso(-62 * MIN + 33_000),
      createdAt: iso(-62 * MIN),
    },
    {
      id: depId('studio'),
      projectId: PRJ_STUDIO,
      commitSha: sha('studio-2'),
      commitMsg: 'fix: поправлена вёрстка карточки проекта на мобильных',
      status: 'success' as DeployStatus,
      logs: STUDIO_OLD_LOG,
      durationMs: 28_000,
      error: null,
      triggeredBy: 'webhook' as TriggeredBy,
      startedAt: iso(-2 * DAY),
      finishedAt: iso(-2 * DAY + 28_000),
      createdAt: iso(-2 * DAY),
    },
    {
      id: depId('studio'),
      projectId: PRJ_STUDIO,
      commitSha: sha('studio-3'),
      commitMsg: 'content: добавлены три новых проекта в портфолио',
      status: 'success' as DeployStatus,
      logs: STUDIO_OLD_LOG,
      durationMs: 30_000,
      error: null,
      triggeredBy: 'manual' as TriggeredBy,
      startedAt: iso(-6 * DAY),
      finishedAt: iso(-6 * DAY + 30_000),
      createdAt: iso(-6 * DAY),
    },
    {
      id: depId('studio'),
      projectId: PRJ_STUDIO,
      commitSha: sha('studio-4'),
      commitMsg: 'chore: обновление зависимостей',
      status: 'cancelled' as DeployStatus,
      logs: log([
        '[06:20:01] ==> Fetch',
        '[06:20:02] ==> Checkout',
        '[06:20:03] Деплой отменён владельцем',
      ]),
      durationMs: 4_000,
      error: null,
      triggeredBy: 'manual' as TriggeredBy,
      startedAt: iso(-14 * DAY),
      finishedAt: iso(-14 * DAY + 4_000),
      createdAt: iso(-14 * DAY),
    },
  ],
  [PRJ_DOCS]: [
    {
      id: depId('docs'),
      projectId: PRJ_DOCS,
      commitSha: sha('docs-1'),
      commitMsg: 'docs: добавлен раздел про вебхуки',
      status: 'success' as DeployStatus,
      logs: DOCS_SUCCESS_LOG,
      durationMs: 45_000,
      error: null,
      triggeredBy: 'manual' as TriggeredBy,
      startedAt: iso(-3 * HOUR),
      finishedAt: iso(-3 * HOUR + 45_000),
      createdAt: iso(-3 * HOUR),
    },
    {
      id: depId('docs'),
      projectId: PRJ_DOCS,
      commitSha: sha('docs-2'),
      commitMsg: 'docs: обновлена страница быстрого старта',
      status: 'success' as DeployStatus,
      logs: DOCS_OLD_LOG,
      durationMs: 41_000,
      error: null,
      triggeredBy: 'webhook' as TriggeredBy,
      startedAt: iso(-1 * DAY),
      finishedAt: iso(-1 * DAY + 41_000),
      createdAt: iso(-1 * DAY),
    },
    {
      id: depId('docs'),
      projectId: PRJ_DOCS,
      commitSha: sha('docs-3'),
      commitMsg: 'fix: битые ссылки в разделе API',
      status: 'success' as DeployStatus,
      logs: DOCS_OLD_LOG,
      durationMs: 39_000,
      error: null,
      triggeredBy: 'manual' as TriggeredBy,
      startedAt: iso(-5 * DAY),
      finishedAt: iso(-5 * DAY + 39_000),
      createdAt: iso(-5 * DAY),
    },
    {
      id: depId('docs'),
      projectId: PRJ_DOCS,
      commitSha: sha('docs-4'),
      commitMsg: 'feat: новая тема оформления',
      status: 'failed' as DeployStatus,
      logs: DOCS_FAILED_LOG,
      durationMs: 23_000,
      error: 'Сборка завершилась с кодом 1 (см. лог)',
      triggeredBy: 'manual' as TriggeredBy,
      startedAt: iso(-12 * DAY),
      finishedAt: iso(-12 * DAY + 23_000),
      createdAt: iso(-12 * DAY),
    },
  ],
  [PRJ_BLOG]: [
    {
      id: depId('blog'),
      projectId: PRJ_BLOG,
      commitSha: sha('blog-1'),
      commitMsg: 'feat: добавлена страница тегов',
      status: 'success' as DeployStatus,
      logs: BLOG_SUCCESS_LOG,
      durationMs: 27_000,
      error: null,
      triggeredBy: 'webhook' as TriggeredBy,
      startedAt: iso(-26 * HOUR),
      finishedAt: iso(-26 * HOUR + 27_000),
      createdAt: iso(-26 * HOUR),
    },
    {
      id: depId('blog'),
      projectId: PRJ_BLOG,
      commitSha: sha('blog-2'),
      commitMsg: 'fix: поправлена дата публикации в RSS',
      status: 'success' as DeployStatus,
      logs: BLOG_OLD_LOG,
      durationMs: 24_000,
      error: null,
      triggeredBy: 'manual' as TriggeredBy,
      startedAt: iso(-4 * DAY),
      finishedAt: iso(-4 * DAY + 24_000),
      createdAt: iso(-4 * DAY),
    },
    {
      id: depId('blog'),
      projectId: PRJ_BLOG,
      commitSha: sha('blog-3'),
      commitMsg: 'content: три новых поста',
      status: 'success' as DeployStatus,
      logs: BLOG_OLD_LOG,
      durationMs: 26_000,
      error: null,
      triggeredBy: 'cli' as TriggeredBy,
      startedAt: iso(-9 * DAY),
      finishedAt: iso(-9 * DAY + 26_000),
      createdAt: iso(-9 * DAY),
    },
    {
      id: depId('blog'),
      projectId: PRJ_BLOG,
      commitSha: sha('blog-4'),
      commitMsg: 'chore: миграция на content collections',
      status: 'cancelled' as DeployStatus,
      logs: log([
        '[05:10:01] ==> Fetch',
        '[05:10:02] ==> Checkout',
        '[05:10:03] Деплой отменён владельцем',
      ]),
      durationMs: 4_000,
      error: null,
      triggeredBy: 'manual' as TriggeredBy,
      startedAt: iso(-20 * DAY),
      finishedAt: iso(-20 * DAY + 4_000),
      createdAt: iso(-20 * DAY),
    },
  ],
  [PRJ_ATLAS]: [
    {
      id: depId('atlas'),
      projectId: PRJ_ATLAS,
      commitSha: sha('atlas-1'),
      commitMsg: 'feat: новый экспорт отчётов в bot',
      status: 'success' as DeployStatus,
      logs: ATLAS_SUCCESS_LOG,
      durationMs: 79_000,
      error: null,
      triggeredBy: 'manual' as TriggeredBy,
      startedAt: iso(-32 * MIN),
      finishedAt: iso(-32 * MIN + 79_000),
      createdAt: iso(-32 * MIN),
    },
    {
      id: depId('atlas'),
      projectId: PRJ_ATLAS,
      commitSha: sha('atlas-2'),
      commitMsg: 'fix: воркер — ретраи очереди заданий',
      status: 'success' as DeployStatus,
      logs: ATLAS_SUCCESS_LOG,
      durationMs: 74_000,
      error: null,
      triggeredBy: 'webhook' as TriggeredBy,
      startedAt: iso(-1 * DAY),
      finishedAt: iso(-1 * DAY + 74_000),
      createdAt: iso(-1 * DAY),
    },
    {
      id: depId('atlas'),
      projectId: PRJ_ATLAS,
      commitSha: sha('atlas-3'),
      commitMsg: 'feat: дашборд метрик в реальном времени',
      status: 'success' as DeployStatus,
      logs: ATLAS_SUCCESS_LOG,
      durationMs: 81_000,
      error: null,
      triggeredBy: 'manual' as TriggeredBy,
      startedAt: iso(-3 * DAY),
      finishedAt: iso(-3 * DAY + 81_000),
      createdAt: iso(-3 * DAY),
    },
    {
      id: depId('atlas'),
      projectId: PRJ_ATLAS,
      commitSha: sha('atlas-4'),
      commitMsg: 'feat: интеграция бота с новым провайдером оплаты',
      status: 'failed' as DeployStatus,
      logs: ATLAS_FAILED_LOG,
      durationMs: 60_000,
      error: 'Сервис «bot» не прошёл healthcheck — деплой остановлен',
      triggeredBy: 'manual' as TriggeredBy,
      startedAt: iso(-8 * DAY),
      finishedAt: iso(-8 * DAY + 60_000),
      createdAt: iso(-8 * DAY),
    },
    {
      id: depId('atlas'),
      projectId: PRJ_ATLAS,
      commitSha: sha('atlas-5'),
      commitMsg: 'chore: обновлены зависимости всех сервисов',
      status: 'success' as DeployStatus,
      logs: ATLAS_SUCCESS_LOG,
      durationMs: 88_000,
      error: null,
      triggeredBy: 'manual' as TriggeredBy,
      startedAt: iso(-15 * DAY),
      finishedAt: iso(-15 * DAY + 88_000),
      createdAt: iso(-15 * DAY),
    },
  ],
};

/* ────────────────────────────── CMS ────────────────────────────────── */

export const cms = {
  status: {
    enabled: true,
    active: true,
    url: `https://${PORTAL_DOMAIN}`,
    platformDomainSet: true,
  },
  clients: [
    {
      id: 'cms-client-1',
      email: 'client-landing@freimdeploy.dev',
      frostdeployProjectId: PRJ_LANDING,
      siteUrl: `https://landing.${SHOWCASE_DOMAIN}`,
      createdAt: iso(-60 * DAY),
      projectName: 'landing',
    },
    {
      id: 'cms-client-2',
      email: 'client-studio@freimdeploy.dev',
      frostdeployProjectId: PRJ_STUDIO,
      siteUrl: `https://studio.${SHOWCASE_DOMAIN}`,
      createdAt: iso(-40 * DAY),
      projectName: 'studio-site',
    },
  ],
};

/* ──────────────────────────── бэкапы ───────────────────────────────── */

export const backupConfig = {
  endpoint: 'https://s3.cloud.ru',
  region: 'ru-central-1',
  bucket: 'freimdeploy-backups',
  accessKey: 'FD3XAMPLEACCESSKEY',
  secretKey: '••••••••',
  passphrase: '••••••••',
  configured: true,
};

export const backupObjects = [
  { key: 'platform/2026-08-21-0300.tar.gz.age', date: iso(-9 * HOUR), size: 18_874_368 },
  { key: 'platform/2026-08-20-0300.tar.gz.age', date: iso(-33 * HOUR), size: 18_744_320 },
  { key: 'platform/2026-08-19-0300.tar.gz.age', date: iso(-57 * HOUR), size: 18_612_224 },
];

export const backupSnapshots: Record<string, SnapshotInfo[]> = {
  [SRV_LOCAL]: [
    {
      id: 's'.repeat(4) + '1'.repeat(60),
      shortId: 'a1b2c3d4',
      time: iso(-9 * HOUR),
      predeploy: false,
      instance: 'platform',
    },
    {
      id: 's'.repeat(4) + '2'.repeat(60),
      shortId: 'b2c3d4e5',
      time: iso(-9 * HOUR + 5 * MIN),
      predeploy: false,
      instance: 'sites',
    },
    {
      id: 's'.repeat(4) + '3'.repeat(60),
      shortId: 'c3d4e5f6',
      time: iso(-3 * HOUR),
      predeploy: true,
      instance: 'sites',
    },
    {
      id: 's'.repeat(4) + '4'.repeat(60),
      shortId: 'd4e5f6a7',
      time: iso(-33 * HOUR),
      predeploy: false,
      instance: 'platform',
    },
  ],
  [SRV_REMOTE]: [
    {
      id: 's'.repeat(4) + '5'.repeat(60),
      shortId: 'e5f6a7b8',
      time: iso(-11 * HOUR),
      predeploy: false,
      instance: 'platform',
    },
    {
      id: 's'.repeat(4) + '6'.repeat(60),
      shortId: 'f6a7b8c9',
      time: iso(-11 * HOUR + 4 * MIN),
      predeploy: false,
      instance: 'sites',
    },
  ],
};

export const backupRuns: Record<string, BackupRun[]> = {
  [SRV_LOCAL]: [
    {
      id: 'run-1',
      serverId: SRV_LOCAL,
      projectId: null,
      scope: 'platform',
      instance: 'platform',
      startedAt: iso(-9 * HOUR),
      finishedAt: iso(-9 * HOUR + 90_000),
      ok: true,
      exitCode: 0,
      snapshotId: 's'.repeat(4) + '1'.repeat(60),
      bytesAdded: 4_194_304,
      filesNew: 12,
      filesChanged: 34,
      error: null,
      predeploy: false,
      createdAt: iso(-9 * HOUR + 90_000),
    },
    {
      id: 'run-2',
      serverId: SRV_LOCAL,
      projectId: PRJ_LANDING,
      scope: 'sites',
      instance: 'sites',
      startedAt: iso(-3 * HOUR),
      finishedAt: iso(-3 * HOUR + 12_000),
      ok: true,
      exitCode: 0,
      snapshotId: 's'.repeat(4) + '3'.repeat(60),
      bytesAdded: 819_200,
      filesNew: 3,
      filesChanged: 7,
      error: null,
      predeploy: true,
      createdAt: iso(-3 * HOUR + 12_000),
    },
    {
      id: 'run-3',
      serverId: SRV_LOCAL,
      projectId: null,
      scope: 'platform',
      instance: 'platform',
      startedAt: iso(-33 * HOUR),
      finishedAt: iso(-33 * HOUR + 85_000),
      ok: false,
      exitCode: 1,
      snapshotId: null,
      bytesAdded: null,
      filesNew: null,
      filesChanged: null,
      error: 'restic: не удалось подключиться к S3 (таймаут)',
      predeploy: false,
      createdAt: iso(-33 * HOUR + 85_000),
    },
  ],
  [SRV_REMOTE]: [
    {
      id: 'run-4',
      serverId: SRV_REMOTE,
      projectId: null,
      scope: 'platform',
      instance: 'platform',
      startedAt: iso(-11 * HOUR),
      finishedAt: iso(-11 * HOUR + 76_000),
      ok: true,
      exitCode: 0,
      snapshotId: 's'.repeat(4) + '5'.repeat(60),
      bytesAdded: 3_670_016,
      filesNew: 9,
      filesChanged: 21,
      error: null,
      predeploy: false,
      createdAt: iso(-11 * HOUR + 76_000),
    },
    {
      id: 'run-5',
      serverId: SRV_REMOTE,
      projectId: PRJ_ATLAS,
      scope: 'sites',
      instance: 'sites',
      startedAt: iso(-11 * HOUR + 4 * MIN),
      finishedAt: iso(-11 * HOUR + 4 * MIN + 9_000),
      ok: true,
      exitCode: 0,
      snapshotId: 's'.repeat(4) + '6'.repeat(60),
      bytesAdded: 512_000,
      filesNew: 2,
      filesChanged: 5,
      error: null,
      predeploy: false,
      createdAt: iso(-11 * HOUR + 4 * MIN + 9_000),
    },
  ],
};

export const backupActiveJobs: BackupJobView[] = [];

export const backupPolicy = {
  keepDaily: 7,
  keepMonthly: 6,
  keepYearly: 2,
  predeployKeepDays: 3,
  keepLast: 5,
};

export const backupHealth: BackupHealthSummary = {
  ok: true,
  alerts: [],
  generatedAt: iso(0),
};

export const restoreFailure: RestoreFailure | null = null;

export const restoreRuns: RestoreRun[] = [
  {
    id: 'restore-1',
    serverId: SRV_LOCAL,
    targetServerId: SRV_LOCAL,
    projectSlug: 'landing',
    subpath: null,
    snapshotId: 's'.repeat(4) + '3'.repeat(60),
    startedAt: iso(-30 * DAY),
    finishedAt: iso(-30 * DAY + 20_000),
    ok: true,
    stageFailed: null,
    details: 'Проверочное восстановление в тестовый каталог — успешно',
    filesRestored: 128,
    bytesRestored: 3_145_728,
    filesCreated: 100,
    filesOverwritten: 28,
    createdAt: iso(-30 * DAY + 20_000),
  },
];

export const ownerKey = {
  publicKey: 'a'.repeat(64),
  configured: true,
};

export const alertsConfig = {
  deadmanUrl: 'https://healthchecks.io/ping/••••••••',
  webhookUrl: '',
};

/* ──────────────────────────── настройки ────────────────────────────── */

export const platformSettings = {
  github_pat: '••••••••',
  platform_domain: PLATFORM_DOMAIN,
  setup_completed: 'true',
  // Ночное самообновление выключено — тумблер на витрине показывает состояние
  // «по умолчанию», а не уже принятое за посетителя решение.
  self_update_auto_enabled: 'false',
};

export const githubStatus = {
  configured: true,
  expiresAt: iso(60 * DAY),
  valid: true,
  // QA F-7: /github-status answers for both credentials now.
  pat: { configured: true },
  app: { configured: false, installed: false },
};

export const dnsRecords = {
  domain: PLATFORM_DOMAIN,
  serverIp: LOCAL_SERVER_IP,
  isDirect: true,
  records: [
    { type: 'A', name: '@', value: LOCAL_SERVER_IP, description: 'Апекс-домен → сервер панели' },
    {
      type: 'A',
      name: '*',
      value: LOCAL_SERVER_IP,
      description: `Wildcard для проектов *.${PLATFORM_DOMAIN}`,
    },
    { type: 'A', name: 'cms', value: LOCAL_SERVER_IP, description: 'CMS-портал клиентов' },
  ],
};

export const ipWhitelist = {
  list: ['203.0.113.42'],
  yourIp: '203.0.113.42',
};

export const adminDomainSuggestion = {
  suggestion: PANEL_DOMAIN,
  effective: PANEL_DOMAIN,
};

/* ──────────────────────────── безопасность ─────────────────────────── */

export const totpStatus = {
  enabled: true,
  pendingSetup: false,
  recoveryCodesRemaining: 8,
};

export const sessions = [
  {
    id: 'sess-1',
    createdAt: iso(-2 * HOUR),
    lastSeenAt: iso(-1 * MIN),
    expiresAt: iso(30 * DAY),
    ip: '203.0.113.42',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/128',
    current: true,
  },
  {
    id: 'sess-2',
    createdAt: iso(-5 * DAY),
    lastSeenAt: iso(-4 * HOUR),
    expiresAt: iso(25 * DAY),
    ip: '198.51.100.7',
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) Safari/604',
    current: false,
  },
];

export const loginAttempts = {
  attempts: [
    {
      id: 'la-1',
      account: 'admin',
      ip: '203.0.113.42',
      userAgent: 'Chrome/128',
      ok: true,
      stage: 'password',
      createdAt: iso(-2 * HOUR),
    },
    {
      id: 'la-2',
      account: 'admin',
      ip: '192.0.2.55',
      userAgent: 'curl/8.4',
      ok: false,
      stage: 'password',
      createdAt: iso(-9 * HOUR),
    },
    {
      id: 'la-3',
      account: 'admin',
      ip: '192.0.2.55',
      userAgent: 'curl/8.4',
      ok: false,
      stage: 'password',
      createdAt: iso(-9 * HOUR + 5_000),
    },
  ],
  failuresSinceLastSuccess: 0,
  lock: { locked: false, retryAfterSec: 0, recentFailures: 2 },
};

export const mtlsStatus = {
  enabled: false,
  active: false,
  caInitialised: true,
  hasClients: false,
  canEnable: true,
  clients: [],
  revoked: [],
  blockers: [],
  paths: { ca: '/srv/frostdeploy/mtls/ca.pem', bundle: '/srv/frostdeploy/mtls/bundle.pem' },
  // Испытательное включение (F-10) в витрине не показываем: посетитель демо
  // не может ни подтвердить доступ по домену, ни дождаться отката, а баннер
  // с обратным отсчётом обещал бы и то и другое.
  trial: null as { until: number; remainingMs: number; expired: boolean } | null,
};

/* ──────────────────────────── метрики ──────────────────────────────── */

/**
 * Единицы измерения — как у настоящего `getSystemMetrics`
 * (server/src/services/system-service.ts): `memory.*` в МБ, `disk.*` в ГБ,
 * `uptime` в секундах. Дашборд делит `memory` на 1024 (`formatMBtoGB`) и
 * печатает `disk` как есть (`formatGB`) — байты здесь дали бы дичь вида
 * «2707124.0 / 8388608.0 ГБ».
 */
export function systemMetrics() {
  const jitter = (base: number, spread: number) =>
    Math.max(0, Math.min(100, base + (Math.random() - 0.5) * spread));
  const totalMemMB = 8 * 1024; // 8 ГБ
  const usedMemMB = Math.round(2.6 * 1024 + Math.random() * 200);
  return {
    cpu: { usage: Math.round(jitter(24, 16) * 10) / 10, cores: 4 },
    memory: {
      used: usedMemMB,
      total: totalMemMB,
      percentage: Math.round((usedMemMB / totalMemMB) * 10000) / 100,
    },
    disk: {
      used: 38,
      total: 80,
      percentage: 47.5,
    },
    uptime: 14 * (DAY / 1000),
    nodeVersion: 'v22.11.0',
    platform: 'linux',
    /**
     * Версию витрине подставляет сборщик демо (`VITE_DEMO_VERSION`,
     * landing/site/scripts/build-demo.mjs) из последнего тега репозитория.
     * Выдумывать номер тут нельзя: захардкоженный протухнет молча и начнёт
     * врать посетителю. Тега нет (shallow-checkout на Pages, сборка из
     * рабочей копии) — честное `dev`, ровно как у панели, запущенной из
     * исходников.
     */
    version: import.meta.env.VITE_DEMO_VERSION || 'dev',
  };
}

/* ─────────────────── самообновление панели (спека §5.3) ─────────────── */

/**
 * Соседняя минорная версия от установленной: `0.19.0` → `0.20.0`.
 *
 * Номер витрины подставляет сборщик из последнего тега, поэтому «доступную»
 * версию нельзя зашить константой — она обязана считаться от текущей, иначе
 * через один релиз демо начнёт предлагать обновиться назад.
 *
 * `null`, когда номер не разбирается как `x.y.z`: это `dev` (сборка без тега)
 * ИЛИ пред-релиз вида `0.20.0-rc.1`. Запасной константы тут быть не может —
 * ровно она и предложила бы даунгрейд с rc-тега на `0.1.0`, то есть соврала
 * бы в единственную сторону, в которую врать нельзя.
 */
function bumpMinor(version: string): string | null {
  const parts = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!parts) return null;
  return `${parts[1]}.${Number(parts[2]) + 1}.0`;
}

function previousMinor(version: string): string | null {
  const parts = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!parts) return null;
  return `${parts[1]}.${Math.max(0, Number(parts[2]) - 1)}.0`;
}

const INSTALLED_VERSION = systemMetrics().version;
const NEXT_VERSION = bumpMinor(INSTALLED_VERSION);

export const selfUpdate = {
  current: INSTALLED_VERSION,
  /** `null` — предлагать нечего; версию «на всякий случай» витрина не выдумывает. */
  latest: NEXT_VERSION,
  available: NEXT_VERSION !== null,
  /** Сборка из исходников — отдельная причина отказа, у пред-релиза она другая. */
  isDev: INSTALLED_VERSION === 'dev',
};

/**
 * Мутабельная часть: витрина позволяет НАЖАТЬ «Обновить» и увидеть, чем это
 * кончается. `POST /update` переводит фазу в `running`, а три последующих
 * опроса (те самые 3 с карточки) доводят её до `done` с новой версией.
 */
export const selfUpdateDemo: {
  phase: 'idle' | 'running' | 'done';
  polls: number;
  current: string;
  checkedAt: string;
  lastRun: SelfUpdateRun | null;
} = {
  phase: 'idle',
  polls: 0,
  current: selfUpdate.current,
  checkedAt: iso(-3 * HOUR),
  // У сборки без внятного номера прогонов не было и быть не могло — честный
  // `null` вместо выдуманной вчерашней истории.
  lastRun: previousMinor(INSTALLED_VERSION)
    ? {
        startedAt: iso(-DAY),
        fromVersion: previousMinor(INSTALLED_VERSION) as string,
        toVersion: INSTALLED_VERSION,
        trigger: 'auto',
        result: 'success',
        finishedAt: iso(-DAY + 2 * MIN),
      }
    : null,
};

export function selfUpdateStatus(): SelfUpdateStatus {
  const running = selfUpdateDemo.phase === 'running';
  const updateAvailable =
    selfUpdate.latest !== null && selfUpdateDemo.current !== selfUpdate.latest;
  const blockedReason: SelfUpdateBlockedReason | null = running
    ? 'running'
    : selfUpdate.isDev
      ? 'dev'
      : updateAvailable
        ? null
        : // Пред-релиз (`0.20.0-rc.1`) — не «сборка из исходников»: обновлять
          // просто нечего, вниз витрина не зовёт.
          'no_update';
  return {
    currentVersion: selfUpdateDemo.current,
    latest: { version: selfUpdate.latest, checkedAt: selfUpdateDemo.checkedAt },
    updateAvailable,
    unit: running ? 'running' : 'idle',
    queueBusy: false,
    canStart: blockedReason === null,
    blockedReason,
    auto: {
      enabled: platformSettings.self_update_auto_enabled === 'true',
      windowStartHour: 4,
      windowEndHour: 5,
    },
    lastRun: selfUpdateDemo.lastRun,
  };
}

/** Журнал `fd-selfupdate.service` — то же, что человек увидит у себя. */
export function selfUpdateLog(): string[] {
  const from = previousMinor(selfUpdateDemo.current) ?? selfUpdateDemo.current;
  return journalLines('fd-selfupdate', [
    'Checking releases/latest...',
    `Found ${selfUpdateDemo.current}, installed ${from}`,
    `Downloading frostdeploy-${selfUpdateDemo.current}.tar.gz (18.4 MB)`,
    '✔ подпись релиза проверена (ed25519)',
    `Updating ${from} → ${selfUpdateDemo.current}...`,
    'Stopping panel...',
    'Migrating database (2 migrations)...',
    'Starting panel...',
    'Health check: 200 OK',
    `✔ updated to ${selfUpdateDemo.current}`,
  ]);
}

function journalLines(unit: string, lines: string[]): string[] {
  const base = NOW - lines.length * 15_000;
  return lines.map(
    (line, i) => `${new Date(base + i * 15_000).toLocaleString('ru-RU')} fra-1 ${unit}[1]: ${line}`,
  );
}

export const serviceLogs: Record<string, string[]> = {
  frostdeploy: [
    `${new Date(NOW - 60_000).toISOString()} panel: listening on :9000`,
    `${new Date(NOW - 30_000).toISOString()} panel: health check ok`,
  ],
  caddy: [
    `${new Date(NOW - 45_000).toISOString()} caddy: certificate renewed for landing.${SHOWCASE_DOMAIN}`,
    `${new Date(NOW - 20_000).toISOString()} caddy: reload complete`,
  ],
  'fd-shop': journalLines('fd-shop', [
    'Server listening on port 4301',
    'GET /api/health 200 3ms',
    'POST /api/checkout 200 412ms',
    'GET /catalog 200 12ms',
    'Пул соединений с БД: 4/10 занято',
    'GET /api/health 200 2ms',
  ]),
  'fd-atlas': journalLines('fd-atlas', [
    'app: listening on port 4301',
    'app: GET /api/health 200 4ms',
    'bot: polling started',
    'worker: polling queue "reports"',
  ]),
  'fd-atlas-app': journalLines('fd-atlas-app', [
    'Server listening on port 4301',
    'GET /api/health 200 4ms',
    'GET /dashboard 200 18ms',
    'GET /api/reports 200 51ms',
  ]),
  'fd-atlas-bot': journalLines('fd-atlas-bot', [
    'Bot polling started',
    'Update received: /start from user 88213',
    'Payment provider request failed: connection refused',
    'systemd: fd-atlas-bot.service: Main process exited, code=exited, status=1',
    'systemd: fd-atlas-bot.service: Scheduled restart job',
  ]),
  'fd-atlas-worker': journalLines('fd-atlas-worker', [
    'Worker started, polling queue "reports"',
    'Processed job report-8841 in 320ms',
    'Processed job report-8842 in 190ms',
  ]),
};

/* ──────────────────────── трафик и сертификаты ─────────────────────── */

/**
 * Суточная сводка из access-лога Caddy (задача П5). Считается день назад от
 * «сегодня», поэтому витрина не стареет: график всегда упирается во вчера, а
 * не в дату, когда фикстуру писали.
 */
function trafficDays(
  projectId: string,
  base: number,
  topPaths: TrafficStats['topPaths'],
): TrafficStats[] {
  return Array.from({ length: 7 }, (_, i) => {
    const back = 6 - i;
    // Будни выше выходных, плюс лёгкая рябь — прямая линия на графике
    // выглядит как заглушка, а не как трафик.
    const weekday = new Date(Date.now() - back * DAY).getDay();
    const weight = weekday === 0 || weekday === 6 ? 0.55 : 1;
    const requests = Math.round(base * weight * (0.85 + ((i * 37) % 30) / 100));
    return {
      day: iso(-back * DAY).slice(0, 10),
      projectId,
      serviceId: null,
      requests,
      bytesOut: requests * 14_800,
      status2xx: Math.round(requests * 0.94),
      status3xx: Math.round(requests * 0.03),
      status4xx: Math.round(requests * 0.028),
      status5xx: Math.max(0, Math.round(requests * 0.002)),
      topPaths,
    };
  });
}

export const traffic: Record<string, TrafficStats[]> = {
  [PRJ_LANDING]: trafficDays(PRJ_LANDING, 4200, [
    { path: '/', count: 2380 },
    { path: '/pricing', count: 610 },
    { path: '/docs', count: 402 },
    { path: '/blog/deploy-without-docker', count: 188 },
  ]),
  [PRJ_SHOP]: trafficDays(PRJ_SHOP, 9100, [
    { path: '/catalog', count: 3980 },
    { path: '/', count: 2640 },
    { path: '/api/checkout', count: 810 },
    { path: '/cart', count: 705 },
  ]),
  [PRJ_STUDIO]: trafficDays(PRJ_STUDIO, 860, [
    { path: '/', count: 520 },
    { path: '/portfolio', count: 190 },
    { path: '/contacts', count: 84 },
  ]),
  [PRJ_DOCS]: trafficDays(PRJ_DOCS, 1750, [
    { path: '/install', count: 640 },
    { path: '/', count: 520 },
    { path: '/api', count: 310 },
  ]),
  [PRJ_BLOG]: trafficDays(PRJ_BLOG, 1240, [
    { path: '/', count: 480 },
    { path: '/posts/atomic-releases', count: 300 },
    { path: '/rss.xml', count: 210 },
  ]),
  [PRJ_ATLAS]: trafficDays(PRJ_ATLAS, 2600, [
    { path: '/dashboard', count: 1180 },
    { path: '/api/reports', count: 740 },
    { path: '/', count: 380 },
  ]),
};

/**
 * Живая проверка TLS по каждому привязанному домену (задача П5). У `blog`
 * сертификат намеренно на исходе: карточка «истекает через 12 дней» — это
 * то, ради чего экран и сделан, и на витрине он должен быть видимым.
 */
export const certificates: Record<string, CertificateInfo[]> = Object.fromEntries(
  Object.entries(domains).map(([projectId, list]) => [
    projectId,
    list.map((d) => ({
      domain: d.domain,
      ok: true,
      validTo: iso((projectId === PRJ_BLOG ? 12 : 74) * DAY),
      daysLeft: projectId === PRJ_BLOG ? 12 : 74,
      issuer: "Let's Encrypt",
    })),
  ]),
);

/* ─────────────────────── управляемый PostgreSQL ────────────────────── */

/**
 * База заведена только у `shop` — там она нужна по смыслу (заказы), и одного
 * примера достаточно: у остальных проектов карточка показывает «базы нет» с
 * кнопкой создания, а это второй важный экран.
 */
export const databases: Record<string, ManagedDatabase | null> = {
  [PRJ_SHOP]: {
    id: 'db-shop',
    projectId: PRJ_SHOP,
    serverId: SRV_LOCAL,
    slug: PRJ_SHOP,
    engine: 'postgres',
    dbName: 'fd_shop',
    dbUser: 'fd_shop',
    status: 'ready',
    createdAt: iso(-21 * DAY),
    updatedAt: iso(-21 * DAY),
  },
};

/* ───────────────────────── превью проектов (§3.12) ─────────────────── */

/**
 * Состояние превью по проектам — четыре РАЗЛИЧИМЫХ исхода карточки
 * «Продакшн», а не четыре копии одного.
 *
 * Витрина показывает панель целиком, и §3.51 научил её отвечать контрактом,
 * который читает панель. Одинаково удачный кадр у всех шести проектов
 * означал бы, что три из четырёх состояний карточки посетитель не увидит
 * никогда, — ровно тот дефект, который волна 3 нашла на `user` в
 * `/api/auth/check`: витрина показывала УРЕЗАННУЮ панель.
 *
 * `supported: true` — на витрине браузер «есть», иначе кнопка съёмки не
 * появится ни на одном экране и её просто нечем показать.
 */
export const screenshots: Record<string, ScreenshotStatus> = {
  /** Обычный случай: свежий кадр в родном вьюпорте съёмки. */
  [PRJ_LANDING]: {
    capturedAt: iso(-14 * MIN),
    width: 1280,
    height: 800,
    failedAt: null,
    failure: null,
    supported: true,
  },
  /** Кадр старше последнего удачного деплоя — показан прошлый вид сайта. */
  [PRJ_SHOP]: {
    capturedAt: iso(-6 * DAY),
    width: 1280,
    height: 800,
    failedAt: null,
    failure: null,
    supported: true,
  },
  /**
   * Кадр от позавчера + вчерашний провал: провал НЕ затирает удачный кадр
   * (шапка `packages/db/src/schema/project-screenshots.ts`), и карточка обязана
   * сказать, что видно старое.
   */
  [PRJ_DOCS]: {
    capturedAt: iso(-2 * DAY),
    width: 1280,
    height: 800,
    failedAt: iso(-1 * DAY),
    failure: 'Страница не ответила за 20 с',
    supported: true,
  },
  /** Кадра ещё нет — фирменная заглушка и кнопка первой съёмки. */
  [PRJ_BLOG]: {
    capturedAt: null,
    width: null,
    height: null,
    failedAt: null,
    failure: null,
    supported: true,
  },
};

/**
 * Проект, у которого съёмка на хосте НЕ поддерживается (браузера нет). Это
 * штатное состояние, а не поломка: заглушка и НИ ОДНОЙ кнопки.
 */
export const screenshotUnsupported: ScreenshotStatus = {
  capturedAt: null,
  width: null,
  height: null,
  failedAt: null,
  failure: null,
  supported: false,
};

/* ───────────────────────────── GitHub App ──────────────────────────── */

/** App заведён и установлен — иначе половина экрана это мастер создания. */
export const githubApp: GithubAppStatus = {
  configured: true,
  appId: 984_512,
  slug: 'freim-deploy-demo',
  htmlUrl: 'https://github.com/apps/freim-deploy-demo',
  installationId: 61_204_887,
  installed: true,
  onboarding: 'done',
};

/** Репозитории, доступные установке App: те же вымышленные проекты витрины. */
export const githubAppRepos: GithubAppRepo[] = [
  { id: 41_002_101, fullName: 'freim-demo/landing', private: false, defaultBranch: 'main' },
  { id: 41_002_102, fullName: 'freim-demo/shop', private: true, defaultBranch: 'main' },
  { id: 41_002_103, fullName: 'freim-demo/studio-site', private: true, defaultBranch: 'main' },
  { id: 41_002_104, fullName: 'freim-demo/docs', private: false, defaultBranch: 'main' },
  { id: 41_002_105, fullName: 'freim-demo/blog', private: false, defaultBranch: 'main' },
  { id: 41_002_106, fullName: 'freim-demo/atlas', private: true, defaultBranch: 'develop' },
];

/* ──────────────────── аккаунты панели и журнал ─────────────────────── */

/**
 * Кто «вошёл» в витрине (§3.51).
 *
 * До типизации `ok()` витрина отвечала на `GET /api/auth/check` голым
 * `{ authenticated: true }` — БЕЗ `user`. А панель прячет по правам всё
 * (`can()` из `ui/src/lib/permissions.ts` считает `null` за «нет права»,
 * инвариант 8), и посетитель витрины видел урезанную панель: без пункта
 * «Аккаунты», без платформенных секций `/settings`, без настройки бэкапов.
 * Тип поймал это в момент, когда `checkAuth` стал возвращать `user`.
 *
 * Роль — владелец: витрина показывает продукт целиком.
 */
export const currentUser: CurrentUser = {
  id: 'usr-owner',
  username: 'owner',
  displayName: 'Владелец',
  role: 'owner',
  permissions: permissionsForRole('owner'),
};

export const panelUsers: PanelUser[] = [
  {
    id: 'usr-owner',
    username: 'owner',
    displayName: 'Владелец',
    role: 'owner',
    disabled: false,
    totpEnabled: true,
    createdAt: iso(-96 * DAY),
    lastLoginAt: iso(-12 * MIN),
  },
  {
    id: 'usr-maria',
    username: 'maria',
    displayName: 'Мария, разработчик',
    role: 'admin',
    disabled: false,
    totpEnabled: true,
    createdAt: iso(-40 * DAY),
    lastLoginAt: iso(-3 * HOUR),
  },
  {
    id: 'usr-viewer',
    username: 'support',
    displayName: 'Поддержка',
    role: 'viewer',
    disabled: false,
    totpEnabled: false,
    createdAt: iso(-9 * DAY),
    lastLoginAt: iso(-2 * DAY),
  },
];

/** События журнала — тот же набор, что фильтр предлагает в выпадающем списке. */
export const auditEvents = [
  'auth.login',
  'auth.logout',
  'project.create',
  'project.deploy',
  'project.rollback',
  'user.create',
  'settings.update',
];

export const auditEntries: AuditEntry[] = [
  {
    id: 'aud-1',
    ts: iso(-12 * MIN),
    userId: 'usr-owner',
    username: 'owner',
    event: 'auth.login',
    ip: '203.0.113.42',
    details: { method: 'password+totp' },
  },
  {
    id: 'aud-2',
    ts: iso(-17 * MIN),
    userId: 'usr-owner',
    username: 'owner',
    event: 'project.deploy',
    ip: '203.0.113.42',
    details: { project: PRJ_LANDING, commit: 'f766fa8' },
  },
  {
    id: 'aud-3',
    ts: iso(-3 * HOUR),
    userId: 'usr-maria',
    username: 'maria',
    event: 'project.rollback',
    ip: '198.51.100.7',
    details: { project: PRJ_SHOP, to: 'd805d36' },
  },
  {
    id: 'aud-4',
    ts: iso(-2 * DAY),
    userId: 'usr-owner',
    username: 'owner',
    event: 'user.create',
    ip: '203.0.113.42',
    details: { username: 'support', role: 'viewer' },
  },
  {
    id: 'aud-5',
    ts: iso(-9 * DAY),
    userId: 'usr-owner',
    username: 'owner',
    event: 'settings.update',
    ip: '203.0.113.42',
    details: { field: 'platformDomain' },
  },
  /**
   * Действие из ШЕЛЛА на хосте (ROADMAP §3.41): ни аккаунта, ни IP — их и не
   * бывает у инструмента, запущенного по SSH. Строка есть в витрине затем,
   * чтобы бейдж «из шелла» было видно: без неё половина колонки «Кто» никогда
   * не показывается.
   */
  {
    id: 'aud-6',
    ts: iso(-11 * DAY),
    userId: null,
    username: 'cli@freim-demo-01',
    event: 'secrets.reencrypted',
    ip: null,
    details: { osUser: 'root', rotated: 34 },
  },
];
