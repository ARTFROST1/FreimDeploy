import { describe, it, expect } from 'vitest';
import type { FrostdeployConfig } from '@fd/shared';
import { mergeEnvPreview, fileEnvForService, platformEnvPreviewVars } from '../env-preview.js';

describe('mergeEnvPreview', () => {
  it('inherits shared vars with no collisions as source:project', () => {
    const result = mergeEnvPreview({
      shared: [{ key: 'API_URL', value: 'https://api.example.com', isSecret: false }],
      own: [],
      fileEnv: {},
    });

    expect(result).toEqual([
      {
        key: 'API_URL',
        value: 'https://api.example.com',
        isSecret: false,
        source: 'project',
        buildExposed: false,
        overridesShared: false,
        pending: false,
      },
    ]);
  });

  it('own key overrides the shared one — a single row with source:service', () => {
    const result = mergeEnvPreview({
      shared: [{ key: 'API_URL', value: 'https://shared.example.com', isSecret: false }],
      own: [{ key: 'API_URL', value: 'https://own.example.com', isSecret: false }],
      fileEnv: {},
    });

    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({
      key: 'API_URL',
      value: 'https://own.example.com',
      isSecret: false,
      source: 'service',
      buildExposed: false,
      overridesShared: true,
      pending: false,
    });
  });

  it('own key with no shared counterpart is source:service, overridesShared:false', () => {
    const result = mergeEnvPreview({
      shared: [],
      own: [{ key: 'WORKER_ONLY', value: 'x', isSecret: false }],
      fileEnv: {},
    });

    expect(result[0]).toMatchObject({ source: 'service', overridesShared: false });
  });

  it('fileEnv never overrides a panel key but adds new ones', () => {
    const result = mergeEnvPreview({
      shared: [{ key: 'PORT', value: '3000', isSecret: false }],
      own: [],
      fileEnv: { PORT: '9999', NODE_ENV: 'production' },
    });

    expect(result).toEqual([
      {
        key: 'NODE_ENV',
        value: 'production',
        isSecret: false,
        source: 'frostdeploy.json',
        buildExposed: false,
        overridesShared: false,
        pending: false,
      },
      {
        key: 'PORT',
        value: '3000', // panel value wins, not the file's '9999'
        isSecret: false,
        source: 'project',
        buildExposed: false,
        overridesShared: false,
        pending: false,
      },
    ]);
  });

  it('fileEnv key already owned by the service is dropped, not just deprioritized', () => {
    const result = mergeEnvPreview({
      shared: [],
      own: [{ key: 'PORT', value: '3000', isSecret: false }],
      fileEnv: { PORT: '9999' },
    });

    expect(result).toHaveLength(1);
    expect(result[0]!.source).toBe('service');
  });

  it('marks a prefixed key buildExposed regardless of source', () => {
    const result = mergeEnvPreview({
      shared: [{ key: 'PUBLIC_SITE_NAME', value: 'Acme', isSecret: false }],
      own: [],
      fileEnv: { VITE_ANALYTICS_ID: 'abc' },
    });

    const shared = result.find((v) => v.key === 'PUBLIC_SITE_NAME');
    const file = result.find((v) => v.key === 'VITE_ANALYTICS_ID');
    expect(shared?.buildExposed).toBe(true);
    expect(file?.buildExposed).toBe(true);
  });

  it('does not mark a non-prefix-anchored key as buildExposed', () => {
    const result = mergeEnvPreview({
      shared: [{ key: 'MY_PUBLIC_KEY', value: 'x', isSecret: false }],
      own: [],
      fileEnv: {},
    });

    expect(result[0]!.buildExposed).toBe(false);
  });

  // env-redeploy merge: the per-variable «в сборку» opt-in must mirror the
  // pipeline's OR rule (buildExposedEnv) — a flagged non-prefixed panel var
  // previews as build-exposed, while frostdeploy.json vars stay prefix-only
  // (a repo must not opt its own keys into the build env).
  it('marks a non-prefixed panel var buildExposed when the owner ticked the flag', () => {
    const result = mergeEnvPreview({
      shared: [{ key: 'INDEXNOW_KEY', value: 'k', isSecret: false, buildExposed: true }],
      own: [{ key: 'PLAIN_KEY', value: 'v', isSecret: false, buildExposed: false }],
      fileEnv: {},
    });

    expect(result.find((v) => v.key === 'INDEXNOW_KEY')?.buildExposed).toBe(true);
    expect(result.find((v) => v.key === 'PLAIN_KEY')?.buildExposed).toBe(false);
  });

  it('keeps a secret value masked — never decrypts or invents a real value', () => {
    const result = mergeEnvPreview({
      shared: [{ key: 'DB_PASSWORD', value: '••••••••', isSecret: true }],
      own: [],
      fileEnv: {},
    });

    expect(result[0]).toEqual({
      key: 'DB_PASSWORD',
      value: '••••••••',
      isSecret: true,
      source: 'project',
      buildExposed: false,
      overridesShared: false,
      pending: false,
    });
  });

  it('fileEnv-sourced vars are always isSecret:false', () => {
    const result = mergeEnvPreview({
      shared: [],
      own: [],
      fileEnv: { SOME_TOKEN: 'plain-default' },
    });

    expect(result[0]!.isSecret).toBe(false);
  });

  it('sorts the merged result by key, ascending', () => {
    const result = mergeEnvPreview({
      shared: [
        { key: 'ZEBRA', value: '1', isSecret: false },
        { key: 'ALPHA', value: '2', isSecret: false },
      ],
      own: [{ key: 'MIDDLE', value: '3', isSecret: false }],
      fileEnv: { BRAVO: '4' },
    });

    expect(result.map((v) => v.key)).toEqual(['ALPHA', 'BRAVO', 'MIDDLE', 'ZEBRA']);
  });

  it('returns [] for entirely empty input', () => {
    expect(mergeEnvPreview({ shared: [], own: [], fileEnv: {} })).toEqual([]);
  });
});

/**
 * §9.5 + §8.7: превью обязано зеркалить `renderServiceEnv`, а платформенного
 * слоя не знало вовсе — владелец не видел ни `FD_SHARED_DIR`, ни портов
 * соседей, хотя пайплайн пишет их в env-файл каждого сервиса.
 */
describe('mergeEnvPreview — платформенный слой (§9.5)', () => {
  it('показывает платформенную переменную как отдельный источник', () => {
    const result = mergeEnvPreview({
      shared: [],
      own: [],
      fileEnv: {},
      platform: [{ key: 'FD_SHARED_DIR', value: '/srv/frostdeploy/shop/shared' }],
    });

    expect(result).toEqual([
      {
        key: 'FD_SHARED_DIR',
        value: '/srv/frostdeploy/shop/shared',
        isSecret: false,
        source: 'platform',
        buildExposed: false,
        overridesShared: false,
        pending: false,
      },
    ]);
  });

  // Порт соседа выделяет первый деплой. Показать строку без значения честнее,
  // чем не показать её вовсе или выдумать значение.
  it('переменная без значения помечается pending, а не прячется', () => {
    const result = mergeEnvPreview({
      shared: [],
      own: [],
      fileEnv: {},
      platform: [{ key: 'FD_SVC_API_PORT', value: null }],
    });

    expect(result[0]).toMatchObject({ key: 'FD_SVC_API_PORT', value: '', pending: true });
  });

  it('слой самый нижний: ключ, занятый панелью или файлом, не появляется', () => {
    const result = mergeEnvPreview({
      shared: [{ key: 'FD_SHARED_DIR', value: '/mnt/data', isSecret: false }],
      own: [],
      fileEnv: { FD_SVC_API_PORT: '9999' },
      platform: [
        { key: 'FD_SHARED_DIR', value: '/srv/frostdeploy/shop/shared' },
        { key: 'FD_SVC_API_PORT', value: '4301' },
      ],
    });

    expect(result.map((v) => [v.key, v.source, v.value])).toEqual([
      ['FD_SHARED_DIR', 'project', '/mnt/data'],
      ['FD_SVC_API_PORT', 'frostdeploy.json', '9999'],
    ]);
  });

  it('без platform поведение прежнее', () => {
    const result = mergeEnvPreview({
      shared: [{ key: 'A', value: '1', isSecret: false }],
      own: [],
      fileEnv: {},
    });
    expect(result.map((v) => v.source)).toEqual(['project']);
  });
});

describe('platformEnvPreviewVars (§9.5)', () => {
  const svc = (
    over: Partial<Parameters<typeof platformEnvPreviewVars>[0]['services'][number]>,
  ) => ({
    name: 'web',
    port: 4301,
    runtime: 'node' as const,
    role: 'web' as const,
    ...over,
  });

  it('одиночный проект получает только FD_SHARED_DIR — соседей у него нет', () => {
    const vars = platformEnvPreviewVars({
      baseDir: '/srv/frostdeploy/shop',
      services: [svc({})],
      multiservice: false,
    });
    expect(vars).toEqual([{ key: 'FD_SHARED_DIR', value: '/srv/frostdeploy/shop/shared' }]);
  });

  it('мультисервис добавляет порты соседей, включая собственный', () => {
    const vars = platformEnvPreviewVars({
      baseDir: '/srv/frostdeploy/shop',
      services: [svc({}), svc({ name: 'api-v2', port: 4302 })],
      multiservice: true,
    });
    expect(vars).toEqual([
      { key: 'FD_SHARED_DIR', value: '/srv/frostdeploy/shop/shared' },
      { key: 'FD_SVC_WEB_PORT', value: '4301' },
      // дефис в имени сервиса → подчёркивание, правило берётся у самого пайплайна
      { key: 'FD_SVC_API_V2_PORT', value: '4302' },
    ]);
  });

  it('web-сервис без выделенного порта показывается без значения', () => {
    const vars = platformEnvPreviewVars({
      baseDir: '/srv/frostdeploy/shop',
      services: [svc({ port: null })],
      multiservice: true,
    });
    expect(vars).toContainEqual({ key: 'FD_SVC_WEB_PORT', value: null });
  });

  it('воркер и static не попадают в набор вовсе — порт им не положен', () => {
    const vars = platformEnvPreviewVars({
      baseDir: '/srv/frostdeploy/shop',
      services: [
        svc({ name: 'bot', port: null, runtime: 'python', role: 'worker' }),
        svc({ name: 'site', port: null, runtime: 'static' }),
      ],
      multiservice: true,
    });
    expect(vars.map((v) => v.key)).toEqual(['FD_SHARED_DIR']);
  });
});

describe('fileEnvForService', () => {
  // Must mirror resolveServices (frostdeploy-config.ts) exactly — the
  // preview must never claim a run.env value the deploy pipeline won't
  // actually produce for that service.

  it('multi-service file (services[] present): matches by service name', () => {
    const config: FrostdeployConfig = {
      services: [
        {
          name: 'app',
          runtime: 'node',
          run: { command: 'node index.js', env: { APP_ONLY: 'app-value' } },
        },
        {
          name: 'telegram-bot',
          runtime: 'node',
          run: { command: 'node bot.js', env: { BOT_ONLY: 'bot-value' } },
        },
      ],
    };

    expect(fileEnvForService(config, { name: 'app', isPrimary: true })).toEqual({
      APP_ONLY: 'app-value',
    });
    expect(fileEnvForService(config, { name: 'telegram-bot', isPrimary: false })).toEqual({
      BOT_ONLY: 'bot-value',
    });
  });

  it('multi-service file: a service name absent from services[] gets {}', () => {
    const config: FrostdeployConfig = {
      services: [
        { name: 'app', runtime: 'node', run: { command: 'node index.js', env: { X: '1' } } },
      ],
    };

    expect(fileEnvForService(config, { name: 'unknown-service', isPrimary: false })).toEqual({});
  });

  it('legacy file (no services[]): the primary service gets the top-level run.env', () => {
    const config: FrostdeployConfig = {
      kind: 'node',
      run: { command: 'node index.js', env: { DATA_DIR: '/srv/data' } },
    };

    expect(fileEnvForService(config, { name: 'app', isPrimary: true })).toEqual({
      DATA_DIR: '/srv/data',
    });
  });

  it('legacy file (no services[]): a non-primary service gets {} — this is the merge blocker fix', () => {
    // Ground truth: resolveServices' DB-driven multi path (no file
    // services[], >1 db row) hands the top-level run.env to dbServices[0]
    // alone (via resolveDeployConfig); every other row goes through
    // resolveKeptDbRow, which hardcodes fileEnv: {}. A silent
    // frostdeploy.json must never make the preview claim otherwise for a
    // second/third DB service (e.g. a wizard-created telegram-bot).
    const config: FrostdeployConfig = {
      kind: 'node',
      run: { command: 'node index.js', env: { DATA_DIR: '/srv/data' } },
    };

    expect(fileEnvForService(config, { name: 'telegram-bot', isPrimary: false })).toEqual({});
  });

  it('legacy file (no services[]): no service context (project-level) gets {}', () => {
    const config: FrostdeployConfig = {
      kind: 'node',
      run: { command: 'node index.js', env: { DATA_DIR: '/srv/data' } },
    };

    expect(fileEnvForService(config, null)).toEqual({});
  });

  it('no run.env at all: primary service still gets {}, not undefined', () => {
    const config: FrostdeployConfig = { kind: 'static' };
    expect(fileEnvForService(config, { name: 'app', isPrimary: true })).toEqual({});
  });

  it('multi-service file with no service context (project-level) gets {}', () => {
    const config: FrostdeployConfig = {
      services: [
        { name: 'app', runtime: 'node', run: { command: 'node index.js', env: { X: '1' } } },
      ],
    };

    expect(fileEnvForService(config, null)).toEqual({});
  });
});
