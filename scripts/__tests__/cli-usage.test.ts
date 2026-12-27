import { execFileSync, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

import { describe, it, expect } from 'vitest';

/**
 * `frostdeploy help` — единственное место, где владелец читает, ЧТО делает
 * `reset-password` и какой аккаунт означает пустое поле «Пользователь» на
 * форме входа. Это же и путь назад в запертую панель (QA D-10).
 *
 * QA F-24 (живой прогон 2026-08-30, rc.93): текст справки лежал в heredoc с
 * НЕзакавыченным разделителем (`<<EOF` — потому что ниже нужен `${BRANCH}`),
 * и обратные кавычки вокруг `owner` bash раскрывал как подстановку команды.
 * Справка печатала «owner: command not found» в stderr и теряла само имя
 * аккаунта — ровно то слово, ради которого строку и писали.
 *
 * Отсюда два требования, которые дешевле проверять, чем помнить:
 *   1) справка не пишет НИЧЕГО в stderr;
 *   2) имя аккаунта в ней есть.
 */
const ROOT = resolve(import.meta.dirname, '../..');

/**
 * Вариант ровно один: `scripts/dist/frostdeploy` — тот, что build/assemble.sh
 * кладёт в тарбол и что стоит на живых хостах. Прежний `scripts/frostdeploy`
 * («вариант для разработки») был остатком v1: в релиз он не ехал, правки в
 * него уходили в никуда, и его удалили вместе с мёртвым установщиком.
 * Список оставлен списком намеренно — чтобы вернуть второй CLI (например,
 * портальный) было делом одной строки, а не переписывания теста.
 */
const CLIS = [['scripts/dist/frostdeploy', 'вариант, который едет в релиз']] as const;

describe('frostdeploy help', () => {
  for (const [rel, what] of CLIS) {
    describe(`${rel} — ${what}`, () => {
      it('синтаксически валиден', () => {
        expect(() => execFileSync('bash', ['-n', resolve(ROOT, rel)])).not.toThrow();
      });

      it('печатает справку и молчит в stderr', () => {
        // Именно spawnSync: execFileSync при пустом stderr вернёт то же самое
        // и на сломанном скрипте — stderr надо ПРОЧИТАТЬ, а не предположить.
        const run = spawnSync('bash', [resolve(ROOT, rel), 'help'], {
          cwd: ROOT,
          encoding: 'utf8',
        });
        expect(run.status).toBe(0);
        expect(run.stdout).toContain('frostdeploy — manage this Freim Deploy install');
        expect(run.stderr).toBe('');
      });

      it('называет аккаунт, который означает пустое поле «Пользователь»', () => {
        const stdout = execFileSync('bash', [resolve(ROOT, rel), 'help'], {
          cwd: ROOT,
          encoding: 'utf8',
        });
        expect(stdout).toContain('reset-password');
        // Собственно регрессия: подстановка съедала это слово целиком.
        expect(stdout).toMatch(/\bowner\b/);
        expect(stdout).not.toContain('command not found');
      });
    });
  }
});
