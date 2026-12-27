import { describe, it, expect } from 'vitest';
import type { Deployment, Project } from '@fd/shared';
import {
  dailyDeployCounts,
  deploySuccessRate,
  projectStatusCounts,
  activeProjectsCount,
  summarizeServers,
  type ServerFleetRow,
} from '../dashboard-stats';

/**
 * Task 3 (Обзор): чистые агрегаты для тайлов дашборда. Никакого React —
 * только ui/src/lib (CI-ловушка: фронт-тесты не импортируют .tsx).
 */

function deploy(overrides: Partial<Deployment> = {}): Deployment {
  return {
    id: 'd1',
    projectId: 'p1',
    commitSha: 'abcdef1234567890',
    commitMsg: null,
    status: 'success',
    logs: null,
    durationMs: 1000,
    error: null,
    triggeredBy: 'manual',
    startedAt: '2026-08-20T10:00:00.000Z',
    finishedAt: '2026-08-20T10:01:00.000Z',
    createdAt: '2026-08-20T10:00:00.000Z',
    ...overrides,
  };
}

function project(overrides: Partial<Project> = {}): Project {
  return {
    id: 'p1',
    name: 'demo',
    serverId: 's1',
    clientId: null,
    repoUrl: 'https://github.com/x/demo',
    branch: 'main',
    domain: 'demo.example.com',
    kind: 'node',
    runtime: 'systemd',
    appRuntime: 'node',
    role: 'web',
    port: 3000,
    framework: 'astro-ssr',
    buildCmd: null,
    startCmd: null,
    outputDir: null,
    rootDir: null,
    baseDir: '/srv/demo',
    deployTarget: null,
    serviceName: 'demo',
    currentSha: 'abcdef1',
    caddyExtra: null,
    extraPath: null,
    unixUser: 'fd-demo',
    runUser: 'fd-demo',
    limitNofile: null,
    memMax: null,
    cpuQuota: null,
    hasPortalAccess: false,
    autoDeploy: false,
    autoDeployBranch: null,
    hasWebhookSecret: false,
    status: 'active',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-08-20T10:00:00.000Z',
    ...overrides,
  };
}

describe('dailyDeployCounts', () => {
  const now = new Date('2026-08-21T12:00:00.000Z');

  it('returns one zero-filled bucket per day, oldest first, "today" last', () => {
    const buckets = dailyDeployCounts([], 7, now);
    expect(buckets).toHaveLength(7);
    expect(buckets.map((b) => b.count)).toEqual([0, 0, 0, 0, 0, 0, 0]);
    expect(buckets[0]!.date).toBe('2026-08-15');
    expect(buckets[6]!.date).toBe('2026-08-21');
  });

  it('buckets deploys by UTC calendar day of createdAt', () => {
    const deploys = [
      deploy({ createdAt: '2026-08-21T09:00:00.000Z' }),
      deploy({ createdAt: '2026-08-21T23:59:59.000Z' }),
      deploy({ createdAt: '2026-08-19T00:00:00.000Z' }),
    ];
    const buckets = dailyDeployCounts(deploys, 7, now);
    const byDate = Object.fromEntries(buckets.map((b) => [b.date, b.count]));
    expect(byDate['2026-08-21']).toBe(2);
    expect(byDate['2026-08-19']).toBe(1);
    expect(byDate['2026-08-20']).toBe(0);
  });

  it('drops deploys older than the window', () => {
    const deploys = [deploy({ createdAt: '2026-08-01T00:00:00.000Z' })];
    const buckets = dailyDeployCounts(deploys, 7, now);
    expect(buckets.reduce((sum, b) => sum + b.count, 0)).toBe(0);
  });
});

describe('deploySuccessRate', () => {
  /**
   * Фиксированное «сейчас» обязательно: окно у deploySuccessRate — 7 дней, а
   * `deploy()` штампует `createdAt` 2026-08-20. Без него тесты проходили ровно
   * до 2026-08-27, а потом фикстура выпадала из окна и доля становилась null —
   * тест-бомба замедленного действия, а не проверка поведения.
   */
  const now = new Date('2026-08-22T12:00:00.000Z');

  it('returns null when there are no finished deploys', () => {
    expect(deploySuccessRate([])).toBeNull();
    expect(
      deploySuccessRate([deploy({ status: 'queued' }), deploy({ status: 'building' })]),
    ).toBeNull();
  });

  it('divides success by finished (success+failed+cancelled), ignoring in-flight', () => {
    const deploys = [
      deploy({ status: 'success' }),
      deploy({ status: 'success' }),
      deploy({ status: 'failed' }),
      deploy({ status: 'cancelled' }),
      deploy({ status: 'deploying' }),
    ];
    expect(deploySuccessRate(deploys, 7, now)).toBeCloseTo(2 / 4);
  });

  it('is 1 when every finished deploy succeeded', () => {
    expect(deploySuccessRate([deploy({ status: 'success' })], 7, now)).toBe(1);
  });

  it('is 0 when every finished deploy failed', () => {
    expect(deploySuccessRate([deploy({ status: 'failed' })], 7, now)).toBe(0);
  });

  /**
   * Тайл подписан «Успешность (7 дней)» и стоит рядом со спарклайном
   * «Деплои за 7 дней». Пока окна не было, доля считалась по всей истории,
   * пришедшей на страницу (до 5 деплоев на проект), и одна давняя неудача
   * навсегда занижала недельную успешность — число врало подписи.
   */
  it('counts only deploys inside the window, like dailyDeployCounts', () => {
    const now = new Date('2026-08-22T12:00:00.000Z');
    const deploys = [
      deploy({ status: 'success', createdAt: '2026-08-22T09:00:00.000Z' }),
      deploy({ status: 'success', createdAt: '2026-08-18T09:00:00.000Z' }),
      // За краем окна (16-е — восьмой день назад): не должен считаться.
      deploy({ status: 'failed', createdAt: '2026-08-15T09:00:00.000Z' }),
    ];
    expect(deploySuccessRate(deploys, 7, now)).toBe(1);
  });

  it('includes the oldest day of the window and excludes the day before it', () => {
    const now = new Date('2026-08-22T12:00:00.000Z');
    // Окно из 7 дней, включая сегодня → самый старый день это 16-е.
    const onEdge = deploy({ status: 'failed', createdAt: '2026-08-16T00:00:00.000Z' });
    const justOutside = deploy({ status: 'failed', createdAt: '2026-08-15T23:59:59.999Z' });
    const win = deploy({ status: 'success', createdAt: '2026-08-22T09:00:00.000Z' });

    expect(deploySuccessRate([win, onEdge], 7, now)).toBeCloseTo(1 / 2);
    expect(deploySuccessRate([win, justOutside], 7, now)).toBe(1);
  });

  it('is null when the window holds no finished deploys, even if older ones exist', () => {
    const now = new Date('2026-08-22T12:00:00.000Z');
    expect(
      deploySuccessRate(
        [deploy({ status: 'success', createdAt: '2026-07-01T09:00:00.000Z' })],
        7,
        now,
      ),
    ).toBeNull();
  });
});

describe('projectStatusCounts', () => {
  it('counts every project status, zero-filled for absent statuses', () => {
    const counts = projectStatusCounts([
      project({ status: 'active' }),
      project({ status: 'active' }),
      project({ status: 'error' }),
    ]);
    expect(counts).toEqual({ created: 0, active: 2, deploying: 0, error: 1, stopped: 0 });
  });

  it('returns all-zero for an empty project list', () => {
    expect(projectStatusCounts([])).toEqual({
      created: 0,
      active: 0,
      deploying: 0,
      error: 0,
      stopped: 0,
    });
  });
});

describe('activeProjectsCount', () => {
  it('counts active projects against the total', () => {
    const projects = [
      project({ status: 'active' }),
      project({ status: 'stopped' }),
      project({ status: 'active' }),
    ];
    expect(activeProjectsCount(projects)).toEqual({ active: 2, total: 3 });
  });

  it('handles an empty list', () => {
    expect(activeProjectsCount([])).toEqual({ active: 0, total: 0 });
  });
});

/* ------------------------------------------------------------------ *
 * Тайл «Серверы» (ROADMAP §3.11)
 * ------------------------------------------------------------------ */

const NOW = Date.parse('2026-09-03T12:00:00.000Z');
const HOUR = 3_600_000;

function srv(over: Partial<ServerFleetRow> = {}): ServerFleetRow {
  return {
    status: 'online',
    // Свежий снимок — норма с §3.49: фоновый пинг тикает каждые 10 минут.
    lastSeenAt: new Date(NOW - 5 * 60_000).toISOString(),
    ...over,
  };
}

describe('summarizeServers', () => {
  it('пустой парк не притворяется нулём онлайна', () => {
    expect(summarizeServers([], NOW)).toEqual({
      total: 0,
      online: 0,
      value: '—',
      hint: 'Серверов пока нет',
      warn: false,
    });
  });

  it('значение — в форме соседнего тайла «Проекты активны»', () => {
    const summary = summarizeServers([srv(), srv(), srv({ status: 'unreachable' })], NOW);
    expect(summary.value).toBe('2 из 3');
    expect(summary.total).toBe(3);
    expect(summary.online).toBe(2);
  });

  it('недоступный сервер важнее свежести проверки', () => {
    const summary = summarizeServers([srv(), srv({ status: 'unreachable' })], NOW);
    expect(summary.warn).toBe(true);
    expect(summary.hint).toBe('1 недоступен по последней проверке');
  });

  it('не готовый к деплою сервер называется своим состоянием, а не «недоступен»', () => {
    const summary = summarizeServers([srv({ status: 'provisioning' })], NOW);
    expect(summary.warn).toBe(true);
    expect(summary.hint).toContain('не готов к деплою');
  });

  it('отключённый сервер тоже виден', () => {
    expect(summarizeServers([srv({ status: 'disabled' })], NOW).hint).toBe('1 отключён');
  });

  it('свежий парк подписан просто — фоновый пинг ограничил возраст сверху (§3.49)', () => {
    // До фонового пинга (`server-health-scheduler.ts`, тик 10 минут) возраст
    // был ОБЯЗАН стоять в подписи: снимок писало только ручное «Проверить», и
    // его давность была неизвестна. Теперь она ограничена сверху.
    const summary = summarizeServers(
      [srv({ lastSeenAt: new Date(NOW - 5 * 60_000).toISOString() }), srv()],
      NOW,
    );
    expect(summary.warn).toBe(false);
    expect(summary.hint).toBe('Все на связи');
  });

  it('снимок старше часа — пинг не тикает, и об этом говорим вслух', () => {
    // Шесть пропущенных тиков подряд — это не перезапуск панели; молчать о
    // возрасте здесь значит вернуть исходное враньё «2 из 2» о настоящем.
    const summary = summarizeServers(
      [srv({ lastSeenAt: new Date(NOW - HOUR).toISOString() })],
      NOW,
    );
    expect(summary.hint).toBe('Все на связи · проверка устарела: 1 ч назад');
  });

  it('возраст считается по ХУДШЕМУ серверу, а не по самому свежему', () => {
    const summary = summarizeServers(
      [
        srv({ lastSeenAt: new Date(NOW - 5 * 60_000).toISOString() }),
        srv({ lastSeenAt: new Date(NOW - 9 * 24 * HOUR).toISOString() }),
      ],
      NOW,
    );
    expect(summary.hint).toBe('Все на связи · проверка устарела: 9 дн назад');
  });

  it('ни разу не проверенный сервер обнуляет свежесть соседей', () => {
    const summary = summarizeServers([srv(), srv({ lastSeenAt: null })], NOW);
    expect(summary.hint).toBe('Состояние ещё не проверялось');
  });
});
