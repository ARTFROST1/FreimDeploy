import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';

import {
  domainApplies,
  isProjectDomainReady,
  projectDomainPayload,
  projectDomainProblem,
} from '../new-project-domain';
import type { ProjectType } from '../project-type';

const SRC = resolve(import.meta.dirname, '../..');

const WEB: ProjectType = { runtime: 'node', role: 'web' };
const STATIC: ProjectType = { runtime: 'static', role: 'web' };
const WORKER: ProjectType = { runtime: 'node', role: 'worker' };
const PY_WORKER: ProjectType = { runtime: 'python', role: 'worker' };

describe('domainApplies', () => {
  it('предлагает домен тому, кто отвечает на запросы', () => {
    expect(domainApplies(WEB, false)).toBe(true);
    expect(domainApplies(STATIC, false)).toBe(true);
  });

  it('не предлагает домен воркеру — схема сервиса ему домен запрещает', () => {
    expect(domainApplies(WORKER, false)).toBe(false);
    expect(domainApplies(PY_WORKER, false)).toBe(false);
  });

  it('не предлагает домен на guest-сервере — конфиг Caddy туда не пишется', () => {
    expect(domainApplies(WEB, true)).toBe(false);
    expect(domainApplies(STATIC, true)).toBe(false);
  });
});

describe('projectDomainProblem', () => {
  it('пустое поле — не ошибка: домен необязателен, адрес платформы работает всегда', () => {
    expect(projectDomainProblem('')).toBeNull();
    expect(projectDomainProblem('   ')).toBeNull();
  });

  it('пропускает нормальные FQDN', () => {
    expect(projectDomainProblem('example.com')).toBeNull();
    expect(projectDomainProblem('shop.example.com')).toBeNull();
    expect(projectDomainProblem('  example.co.uk  ')).toBeNull();
  });

  it('отклоняет голый IP — Caddy не выпустит на него сертификат', () => {
    expect(projectDomainProblem('203.0.113.5')).not.toBeNull();
  });

  it('отклоняет одну метку и мусор', () => {
    expect(projectDomainProblem('localhost')).not.toBeNull();
    expect(projectDomainProblem('http://example.com')).not.toBeNull();
    expect(projectDomainProblem('пример.рф')).not.toBeNull();
  });

  it('отклоняет слишком длинное имя', () => {
    const long = `${'a'.repeat(250)}.com`;
    expect(projectDomainProblem(long)).toBe('Слишком длинный домен');
  });
});

describe('isProjectDomainReady', () => {
  it('пускает дальше пустое и валидное, держит мусор', () => {
    expect(isProjectDomainReady('')).toBe(true);
    expect(isProjectDomainReady('example.com')).toBe(true);
    expect(isProjectDomainReady('example')).toBe(false);
  });
});

describe('projectDomainPayload', () => {
  it('кладёт в тело обрезанный домен', () => {
    expect(projectDomainPayload('  shop.example.com ', true)).toEqual({
      domain: 'shop.example.com',
    });
  });

  it('пустое поле не превращается в пустую строку на проводе', () => {
    expect(projectDomainPayload('', true)).toEqual({});
    expect(projectDomainPayload('   ', true)).toEqual({});
  });

  it('скрытое поле не отправляет набранное раньше значение', () => {
    // Владелец набрал домен, потом сменил тип на воркер (или сервер на guest) —
    // поле пропало с экрана, и уехать его значение не должно.
    expect(projectDomainPayload('example.com', false)).toEqual({});
  });

  it('невалидное значение не уезжает даже мимо кнопки «Далее»', () => {
    expect(projectDomainPayload('203.0.113.5', true)).toEqual({});
  });
});

/**
 * Drift-guard (инвариант 5 карты docs/map/ui.md — jsdom в проекте `ui` не
 * поднимается, `.tsx` читается как текст): поле должно быть в мастере, а не
 * только в хелпере, и решение «показывать/не показывать» — общей функцией.
 */
describe('ROADMAP §3.1: мастер спрашивает домен', () => {
  const src = readFileSync(resolve(SRC, 'pages/new-project.tsx'), 'utf8');

  it('форма мастера несёт поле domain', () => {
    expect(src).toContain("from '@/lib/new-project-domain'");
    expect(src).toContain('domain: string;');
    expect(src).toContain('id="domain"');
  });

  it('оба пути создания отдают домен через общий payload-хелпер', () => {
    expect(src.match(/projectDomainPayload\(/g) ?? []).toHaveLength(2);
  });

  it('показ поля решает domainApplies, а не своя копия правила', () => {
    expect(src).toContain('domainApplies(');
    expect(src).not.toContain("role !== 'worker'");
  });
});
