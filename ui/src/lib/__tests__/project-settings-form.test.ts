import { describe, it, expect } from 'vitest';

import {
  projectFormFields,
  shouldSeedProjectForm,
  isAutoDeployDirty,
  type ProjectFormSource,
} from '@/lib/project-settings-form';

function project(over: Partial<ProjectFormSource> = {}): ProjectFormSource {
  return {
    id: 'p1',
    branch: 'main',
    buildCmd: 'npm run build',
    startCmd: 'npm start',
    outputDir: 'dist',
    rootDir: null,
    memMax: null,
    cpuQuota: null,
    autoDeploy: false,
    autoDeployBranch: null,
    ...over,
  };
}

describe('projectFormFields', () => {
  it('превращает null в пустую строку — <Input value> не должен стать uncontrolled', () => {
    expect(projectFormFields(project())).toEqual({
      branch: 'main',
      buildCmd: 'npm run build',
      startCmd: 'npm start',
      outputDir: 'dist',
      rootDir: '',
      memMax: '',
      cpuQuota: '',
      autoDeploy: false,
      autoDeployBranch: '',
    });
  });

  it('переносит значения автодеплоя как есть', () => {
    const f = projectFormFields(project({ autoDeploy: true, autoDeployBranch: 'release' }));
    expect(f.autoDeploy).toBe(true);
    expect(f.autoDeployBranch).toBe('release');
  });
});

describe('shouldSeedProjectForm', () => {
  it('первая загрузка проекта — засеять', () => {
    expect(shouldSeedProjectForm(null, 'p1')).toBe(true);
  });

  it('повторный ответ того же проекта (refetch после invalidateQueries) — НЕ засевать', () => {
    // Ядро дефекта F-1: любая мутация на странице инвалидирует ['project', id],
    // рефетч приносит ещё не сохранённые поля со старыми значениями, и
    // повторный засев затирал намерение владельца (тумблер автодеплоя
    // возвращался в OFF после «Сгенерировать секрет»).
    expect(shouldSeedProjectForm('p1', 'p1')).toBe(false);
  });

  it('сменился проект — засеять заново', () => {
    expect(shouldSeedProjectForm('p1', 'p2')).toBe(true);
  });

  it('проекта ещё нет — не засевать', () => {
    expect(shouldSeedProjectForm(null, undefined)).toBe(false);
    expect(shouldSeedProjectForm('p1', undefined)).toBe(false);
  });
});

describe('isAutoDeployDirty', () => {
  it('нетронутая форма — чисто', () => {
    expect(isAutoDeployDirty(project(), { autoDeploy: false, autoDeployBranch: '' })).toBe(false);
  });

  it('включённый, но не сохранённый тумблер — грязно', () => {
    expect(isAutoDeployDirty(project(), { autoDeploy: true, autoDeployBranch: '' })).toBe(true);
  });

  it('изменённая ветка — грязно', () => {
    expect(isAutoDeployDirty(project(), { autoDeploy: false, autoDeployBranch: 'release' })).toBe(
      true,
    );
  });

  it('пустая ветка и null на сервере — одно и то же (пусто = ветка проекта)', () => {
    expect(
      isAutoDeployDirty(project({ autoDeployBranch: null }), {
        autoDeploy: false,
        autoDeployBranch: '   ',
      }),
    ).toBe(false);
  });

  it('пробелы вокруг ветки не считаются изменением — сохраняем trim()', () => {
    expect(
      isAutoDeployDirty(project({ autoDeployBranch: 'release' }), {
        autoDeploy: false,
        autoDeployBranch: ' release ',
      }),
    ).toBe(false);
  });

  it('проекта нет — сравнивать не с чем', () => {
    expect(isAutoDeployDirty(undefined, { autoDeploy: true, autoDeployBranch: 'x' })).toBe(false);
  });
});
