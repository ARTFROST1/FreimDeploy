import { describe, it, expect } from 'vitest';
import {
  renderServiceEnv,
  serviceEnvMap,
  servicePortEnvVars,
  type PipelineDeps,
} from '../deploy-pipeline.js';

/**
 * Платформенные переменные окружения сервиса (`FD_SVC_<СЕРВИС>_PORT`) и слой,
 * в который они попадают.
 *
 * Порт web-сервису выделяет платформа (`allocatePort`), а соседний сервис того
 * же проекта узнать его ниоткуда не мог: в env-файл шли только переменные
 * панели и `run.env` из frostdeploy.json. Для монорепо, где фронтенд
 * проксирует на локальный бэкенд, это означало «задеплой, подсмотри выданный
 * порт в панели, впиши руками» — и заново после каждой смены роли сервиса.
 */
function depsWith(vars: Array<{ key: string; value: string }>): PipelineDeps {
  return { getEnvVars: () => vars } as unknown as PipelineDeps;
}

describe('servicePortEnvVars', () => {
  it('publishes a port for every service that has one', () => {
    expect(
      servicePortEnvVars([
        { name: 'web', port: 4301 },
        { name: 'api', port: 4302 },
      ]),
    ).toEqual({ FD_SVC_WEB_PORT: '4301', FD_SVC_API_PORT: '4302' });
  });

  // Воркер ничего не слушает, порта у него нет и быть не должно — переменной
  // тоже: пустое значение выглядело бы как «порт есть, просто не знаю какой».
  it('omits services without a port (workers)', () => {
    const vars = servicePortEnvVars([
      { name: 'web', port: 4301 },
      { name: 'worker', port: null },
    ]);
    expect(vars).toEqual({ FD_SVC_WEB_PORT: '4301' });
    expect(Object.keys(vars)).not.toContain('FD_SVC_WORKER_PORT');
  });

  // Имя сервиса — `^[a-z0-9][a-z0-9-]*$` (FROSTDEPLOY-JSON.md), то есть дефис в
  // нём законен, а в имени переменной окружения — нет.
  it('normalises a dashed service name into a valid env key', () => {
    expect(servicePortEnvVars([{ name: 'api-v2', port: 4310 }])).toEqual({
      FD_SVC_API_V2_PORT: '4310',
    });
  });
});

describe('renderServiceEnv — platform layer', () => {
  it('writes platform vars into the env file', () => {
    const { content, count } = renderServiceEnv(
      depsWith([]),
      'p1',
      's1',
      {},
      { FD_SVC_API_PORT: '4302' },
    );
    expect(content).toContain('FD_SVC_API_PORT="4302"');
    expect(count).toBe(1);
  });

  // Приоритет слоёв: platform < fileEnv < dbVars. Платформа подставляет
  // значение по умолчанию, а не отбирает у владельца право его переопределить.
  it('lets a frostdeploy.json run.env value win over the platform one', () => {
    const { content, count } = renderServiceEnv(
      depsWith([]),
      'p1',
      's1',
      { FD_SVC_API_PORT: '9999' },
      { FD_SVC_API_PORT: '4302' },
    );
    expect(content).toContain('FD_SVC_API_PORT="9999"');
    expect(content).not.toContain('4302');
    // Ровно одна строка с этим ключом — дубликат означал бы, что победитель
    // зависит от того, кто именно читает файл (systemd берёт последнюю).
    expect(content.match(/^FD_SVC_API_PORT=/gm)).toHaveLength(1);
    expect(count).toBe(1);
  });

  it('lets a panel (db) value win over both the file and the platform', () => {
    const { content, count } = renderServiceEnv(
      depsWith([{ key: 'FD_SVC_API_PORT', value: '7777' }]),
      'p1',
      's1',
      { FD_SVC_API_PORT: '9999' },
      { FD_SVC_API_PORT: '4302' },
    );
    expect(content).toContain('FD_SVC_API_PORT="7777"');
    expect(content.match(/^FD_SVC_API_PORT=/gm)).toHaveLength(1);
    expect(count).toBe(1);
  });

  it('counts platform, file and db vars together', () => {
    const { count } = renderServiceEnv(
      depsWith([{ key: 'SECRET', value: 's' }]),
      'p1',
      's1',
      { LOG_LEVEL: 'info' },
      { FD_SVC_WEB_PORT: '4301', FD_SVC_API_PORT: '4302' },
    );
    expect(count).toBe(4);
  });

  // Обратная совместимость: пятый параметр опционален, legacy-ветка зовёт
  // функцию без него и обязана получать ровно прежний файл.
  it('renders exactly as before when no platform vars are passed', () => {
    const { content, count } = renderServiceEnv(
      depsWith([{ key: 'SECRET', value: 's' }]),
      'p1',
      's1',
      { LOG_LEVEL: 'info' },
    );
    expect(content).toBe('LOG_LEVEL="info"\nSECRET="s"\n');
    expect(count).toBe(2);
  });
});

/**
 * Окружение шага миграций (`serviceEnvMap`) обязано быть ТЕМ ЖЕ, что уедет
 * сервису в `EnvironmentFile` — иначе миграция пойдёт с одним набором
 * переменных, а через секунду стартующий сервис с другим, и отлаживать
 * «мигрировало, но приложение не видит таблиц» будет нечем. Оба берут список у
 * `serviceEnvVars`; тест держит их в паре.
 */
describe('serviceEnvMap — окружение миграции', () => {
  const deps = depsWith([
    { key: 'DATABASE_URL', value: 'postgres://u:p@127.0.0.1:5432/fdb_x' },
    { key: 'SECRET', value: 'panel-wins' },
  ]);

  it('несёт секреты из панели — build-окружение их не содержит вовсе', () => {
    const env = serviceEnvMap(deps, 'p1', 's1', {});

    expect(env.DATABASE_URL).toBe('postgres://u:p@127.0.0.1:5432/fdb_x');
    expect(env.SECRET).toBe('panel-wins');
  });

  it('соблюдает ту же приоритетность слоёв: platform < fileEnv < панель', () => {
    const env = serviceEnvMap(
      deps,
      'p1',
      's1',
      { SECRET: 'file-loses', FROM_FILE: 'yes' },
      { FD_SVC_API_PORT: '4302', SECRET: 'platform-loses' },
    );

    expect(env.SECRET).toBe('panel-wins');
    expect(env.FROM_FILE).toBe('yes');
    expect(env.FD_SVC_API_PORT).toBe('4302');
  });

  it('содержит ровно то же, что и env-файл сервиса', () => {
    const fileEnv = { FROM_FILE: 'yes' };
    const platform = { FD_SVC_API_PORT: '4302' };
    const { content } = renderServiceEnv(deps, 'p1', 's1', fileEnv, platform);
    const env = serviceEnvMap(deps, 'p1', 's1', fileEnv, platform);

    // Ключи файла и карты совпадают до одного. Значения в файле экранированы
    // под dotenv/systemd, поэтому сравниваем набор ключей, а не сырой текст.
    const fileKeys = content
      .split('\n')
      .filter((l) => l.includes('='))
      .map((l) => l.slice(0, l.indexOf('=')));
    expect(fileKeys.sort()).toEqual(Object.keys(env).sort());
  });
});
