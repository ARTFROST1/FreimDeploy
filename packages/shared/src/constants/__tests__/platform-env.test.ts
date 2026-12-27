import { describe, it, expect } from 'vitest';

import { DATABASE_URL_KEY, PLATFORM_ENV_PREFIX, platformManagedEnvKeys } from '../platform-env.js';

/**
 * Дефект A3 живого деплоя InstaSlider (2026-09-01). На шаге «Переменные»
 * мастера был импортирован dev-`.env`, а в нём `DATABASE_URL` на localhost.
 * Импорт принял его молча. Управляемая база при этом не создавалась, `api` и
 * `worker` ушли в crash-loop с `28P01 password authentication failed`, а деплой
 * в панели выглядел завершённым. Платформа отказалась перезаписать чужую
 * переменную ПОЗЖЕ (409 `ENV_KEY_TAKEN`) — то есть предупреждение существовало,
 * но приходило не в тот момент.
 */
describe('platformManagedEnvKeys', () => {
  it('ловит DATABASE_URL — его пишет управляемая база', () => {
    const found = platformManagedEnvKeys(['OWNER_EMAIL', DATABASE_URL_KEY]);
    expect(found.map((c) => c.key)).toEqual([DATABASE_URL_KEY]);
    expect(found[0]?.reason).toBeTruthy();
  });

  it('ловит PORT — его выделяет платформа каждому web-сервису', () => {
    expect(platformManagedEnvKeys(['PORT']).map((c) => c.key)).toEqual(['PORT']);
  });

  it(`ловит весь префикс ${PLATFORM_ENV_PREFIX}`, () => {
    expect(
      platformManagedEnvKeys(['FD_SVC_API_PORT', 'FD_BUILD_CACHE_DIR']).map((c) => c.key),
    ).toEqual(['FD_SVC_API_PORT', 'FD_BUILD_CACHE_DIR']);
  });

  it('не трогает обычные переменные проекта', () => {
    expect(platformManagedEnvKeys(['POYO_TOKEN', 'DAILY_CREDITS_CAP', 'PUBLIC_BASE_URL'])).toEqual(
      [],
    );
  });

  it('совпадение точное: DATABASE_URL_POOL и MY_FD_X — не платформенные', () => {
    expect(platformManagedEnvKeys(['DATABASE_URL_POOL', 'MY_FD_X', 'PORTAL_KEY'])).toEqual([]);
  });

  it('сохраняет порядок и не повторяет ключ дважды', () => {
    expect(platformManagedEnvKeys(['PORT', 'DATABASE_URL', 'PORT']).map((c) => c.key)).toEqual([
      'PORT',
      'DATABASE_URL',
    ]);
  });

  it('пустой вход — пустой результат', () => {
    expect(platformManagedEnvKeys([])).toEqual([]);
  });
});
