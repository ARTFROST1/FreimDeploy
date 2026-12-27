import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import { groupDeployLogLines, type DeployLogGroupLine } from '../deploy-log-groups';

function line(
  message: string,
  opts: Partial<Omit<DeployLogGroupLine, 'message'>> = {},
): DeployLogGroupLine {
  return { message, timestamp: opts.timestamp ?? '2026-08-21T10:00:00.000Z', ...opts };
}

describe('groupDeployLogLines', () => {
  it('is empty for an empty input', () => {
    expect(groupDeployLogLines([])).toEqual([]);
  });

  it('single-service stream (no `service` field on any line) collapses into one default group', () => {
    const lines = [line('==> Fetch'), line('cloning...'), line('done')];
    const groups = groupDeployLogLines(lines);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.service).toBeUndefined();
    expect(groups[0]!.label).toBe('Деплой');
    expect(groups[0]!.lines).toEqual(lines);
  });

  it('uses a custom defaultLabel for the service-less group when given', () => {
    const groups = groupDeployLogLines([line('hello')], { defaultLabel: 'les-mubles' });
    expect(groups[0]!.label).toBe('les-mubles');
  });

  it('splits lines into one group per distinct `service`, preserving line order within each group', () => {
    const lines = [
      line('project start'),
      line('app: install', { service: 'app' }),
      line('bot: install', { service: 'bot' }),
      line('app: build', { service: 'app' }),
      line('project step 2'),
      line('bot: build', { service: 'bot' }),
    ];
    const groups = groupDeployLogLines(lines);
    expect(groups.map((g) => g.service)).toEqual([undefined, 'app', 'bot']);

    const project = groups.find((g) => g.service === undefined)!;
    expect(project.lines.map((l) => l.message)).toEqual(['project start', 'project step 2']);

    const app = groups.find((g) => g.service === 'app')!;
    expect(app.lines.map((l) => l.message)).toEqual(['app: install', 'app: build']);

    const bot = groups.find((g) => g.service === 'bot')!;
    expect(bot.lines.map((l) => l.message)).toEqual(['bot: install', 'bot: build']);
  });

  it('orders groups by first appearance of their service in the input', () => {
    const lines = [
      line('bot: first', { service: 'bot' }),
      line('app: first', { service: 'app' }),
      line('bot: second', { service: 'bot' }),
    ];
    const groups = groupDeployLogLines(lines);
    expect(groups.map((g) => g.service)).toEqual(['bot', 'app']);
  });

  it('a group with no error-typed lines has hasError=false', () => {
    const groups = groupDeployLogLines([line('a', { type: 'log' }), line('b', { type: 'info' })]);
    expect(groups[0]!.hasError).toBe(false);
  });

  it('a group with at least one error-typed line has hasError=true', () => {
    const groups = groupDeployLogLines([
      line('a', { type: 'log' }),
      line('boom', { type: 'error' }),
    ]);
    expect(groups[0]!.hasError).toBe(true);
  });

  it('an error line in one service does not mark other groups as errored', () => {
    const lines = [
      line('app ok', { service: 'app', type: 'log' }),
      line('bot boom', { service: 'bot', type: 'error' }),
    ];
    const groups = groupDeployLogLines(lines);
    expect(groups.find((g) => g.service === 'app')!.hasError).toBe(false);
    expect(groups.find((g) => g.service === 'bot')!.hasError).toBe(true);
  });

  it('caps a group at N=5000 lines by dropping the oldest (head) lines, keeping the tail', () => {
    const lines = Array.from({ length: 5001 }, (_, i) => line(`line-${i}`));
    const groups = groupDeployLogLines(lines);
    expect(groups[0]!.lines).toHaveLength(5000);
    expect(groups[0]!.lines[0]!.message).toBe('line-1');
    expect(groups[0]!.lines[4999]!.message).toBe('line-5000');
    expect(groups[0]!.truncatedCount).toBe(1);
  });

  it('does not truncate a group at exactly the cap', () => {
    const lines = Array.from({ length: 5000 }, (_, i) => line(`line-${i}`));
    const groups = groupDeployLogLines(lines);
    expect(groups[0]!.lines).toHaveLength(5000);
    expect(groups[0]!.truncatedCount).toBe(0);
  });

  it('honors a custom cap', () => {
    const lines = Array.from({ length: 10 }, (_, i) => line(`line-${i}`));
    const groups = groupDeployLogLines(lines, { cap: 3 });
    expect(groups[0]!.lines.map((l) => l.message)).toEqual(['line-7', 'line-8', 'line-9']);
    expect(groups[0]!.truncatedCount).toBe(7);
  });

  it('hasError considers the full (pre-cap) line set, not just the retained tail', () => {
    const lines = [
      line('boom', { type: 'error' }),
      ...Array.from({ length: 10 }, (_, i) => line(`line-${i}`)),
    ];
    const groups = groupDeployLogLines(lines, { cap: 3 });
    expect(groups[0]!.lines.map((l) => l.message)).not.toContain('boom');
    expect(groups[0]!.hasError).toBe(true);
  });

  it('computes durationMs from the first and last timestamps in the group', () => {
    const groups = groupDeployLogLines([
      line('a', { timestamp: '2026-08-21T10:00:00.000Z' }),
      line('b', { timestamp: '2026-08-21T10:00:05.000Z' }),
      line('c', { timestamp: '2026-08-21T10:00:12.500Z' }),
    ]);
    expect(groups[0]!.durationMs).toBe(12_500);
  });

  it('durationMs uses the full (pre-cap) span, not just the retained tail', () => {
    const lines = [
      line('first', { timestamp: '2026-08-21T10:00:00.000Z' }),
      ...Array.from({ length: 10 }, (_, i) =>
        line(`line-${i}`, { timestamp: `2026-08-21T10:00:${10 + i}.000Z` }),
      ),
    ];
    const groups = groupDeployLogLines(lines, { cap: 3 });
    expect(groups[0]!.durationMs).toBe(19_000);
  });

  it('durationMs is null for a group with a single line', () => {
    const groups = groupDeployLogLines([line('only one')]);
    expect(groups[0]!.durationMs).toBeNull();
  });

  /**
   * UI-F3. Историческая (сохранённая) лента приходит без времени на строку —
   * `parseHistoricalLogs` (deploy-console.tsx) ставит всем строкам ОДИН
   * `new Date()`, потому что пайплайн сохраняет только текст сообщения. Как
   * только живой деплой завершался, консоль переключалась на этот разбор, и
   * карточка, только что показывавшая «6s», начинала писать «0ms» под
   * деплоем, который в шапке той же страницы значился как 25s.
   *
   * Ноль здесь — не измерение, а его отсутствие; карточка уже умеет ничего
   * не рисовать на `null`.
   */
  it('durationMs is null when every line shares one timestamp (историческая лента)', () => {
    const stamp = '2026-09-06T05:44:32.000Z';
    const groups = groupDeployLogLines([
      line('==> Fetching source', { timestamp: stamp }),
      line('[web] install: 0.2s', { timestamp: stamp, service: 'web' }),
      line('[web] build: 0.3s', { timestamp: stamp, service: 'web' }),
      line('<== Pruning old releases', { timestamp: stamp }),
    ]);
    expect(groups).toHaveLength(2);
    for (const g of groups) expect(g.durationMs).toBeNull();
  });

  it('живой замер в целую секунду при этом остаётся числом, а не пропадает', () => {
    const groups = groupDeployLogLines([
      line('start', { timestamp: '2026-09-06T05:44:32.000Z' }),
      line('end', { timestamp: '2026-09-06T05:44:33.000Z' }),
    ]);
    expect(groups[0]!.durationMs).toBe(1_000);
  });

  it('durationMs is null for a group with no parseable timestamps', () => {
    const groups = groupDeployLogLines([
      line('a', { timestamp: 'not-a-date' }),
      line('b', { timestamp: 'still-not-a-date' }),
    ]);
    expect(groups[0]!.durationMs).toBeNull();
  });

  it('falls back to the default label/cap when options is omitted entirely', () => {
    const groups = groupDeployLogLines([line('x')], undefined);
    expect(groups[0]!.label).toBe('Деплой');
  });
});

/**
 * ROADMAP §3.50 — drift-guard на КОММЕНТАРИЙ, а не на поведение.
 *
 * В `ui/src/pages/deploy-console.tsx` стояло утверждение «сервер шлёт `service`
 * на событии `error` так же, как на `log`». Оно было ложным всё время: тип
 * события в `server/src/lib/sse.ts` этого поля не объявляет, а эмитов ровно
 * два, и оба шлют только `error` + `timestamp`. Из-за комментария правку
 * искали не там: красной на мультисервисном деплое становится ПРОЕКТНАЯ
 * карточка — и это правильно, у панели нет доказательства, чей это отказ
 * (`error` эмитится и на общих шагах, где виноватого сервиса не существует, а
 * покрасить невиновного хуже, чем не покрасить никого).
 *
 * Тест держит две половины в паре: появится `service` у события `error` на
 * сервере — упадёт здесь, и панель научат красить карточку сервиса вместе с
 * правкой комментария.
 */
describe('§3.50: событие error и карточка сервиса', () => {
  const sse = readFileSync(
    resolve(import.meta.dirname, '..', '..', '..', '..', 'server/src/lib/sse.ts'),
    'utf8',
  );
  const consoleSrc = readFileSync(
    resolve(import.meta.dirname, '..', '..', 'pages/deploy-console.tsx'),
    'utf8',
  );

  it('серверное событие error поля service НЕ несёт', () => {
    const errorVariant = sse.match(/type: 'error';[^}]*}/)?.[0];
    expect(errorVariant, 'вариант error пропал из SSEEvent').toBeTruthy();
    expect(errorVariant).not.toContain('service');
  });

  it('консоль не утверждает обратного', () => {
    expect(consoleSrc).not.toContain('The server sends `service` on this event');
  });
});
