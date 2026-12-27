import { describe, it, expect } from 'vitest';
import { installDedupeKey } from '../deploy-pipeline.js';

/**
 * Ключ дедупликации установки зависимостей.
 *
 * Установка идёт по разу на сервис, а сервисы монорепо имеют полное право
 * жить в ОДНОМ каталоге приложения (pnpm-workspace ставится только из корня —
 * своих lock-файлов у `apps/*` нет). Три сервиса давали три подряд идущих
 * `pnpm install --frozen-lockfile`: второй и третий — почти no-op, но это
 * минуты каждого деплоя и по слоту кэша на каждого.
 *
 * Дубликат — это совпадение ВСЕГО, от чего зависит установленное дерево:
 * каталог, команда и рантайм. Совпал только каталог — не дубликат.
 */
describe('installDedupeKey', () => {
  const npm = { kind: 'node' as const, installCmd: 'npm ci --include=dev --ignore-scripts' };

  it('treats the same dir, command and runtime as one install', () => {
    expect(installDedupeKey('/rel', npm)).toBe(installDedupeKey('/rel', { ...npm }));
  });

  it('keeps different app dirs apart', () => {
    expect(installDedupeKey('/rel/web', npm)).not.toBe(installDedupeKey('/rel/api', npm));
  });

  // Разные команды в одном каталоге — не дубликат: флаги (--omit=dev,
  // --ignore-scripts) меняют установленное дерево при том же lock-файле, ровно
  // как в ключе кэша зависимостей (dep-store.ts).
  it('keeps different install commands apart even in one dir', () => {
    expect(installDedupeKey('/rel', npm)).not.toBe(
      installDedupeKey('/rel', { ...npm, installCmd: 'pnpm install --frozen-lockfile' }),
    );
  });

  // Один и тот же текст команды под разными рантаймами ставит РАЗНОЕ (venv
  // против node_modules) — склеивать нельзя.
  it('keeps node and python apart', () => {
    expect(installDedupeKey('/rel', { kind: 'node', installCmd: 'make deps' })).not.toBe(
      installDedupeKey('/rel', { kind: 'python', installCmd: 'make deps' }),
    );
  });

  // Ставить нечего — и дедуплицировать нечего: каждый сервис сам напишет об
  // этом в свой лог, лишней работы за этим не стоит.
  it('has no key when there is nothing to install', () => {
    expect(installDedupeKey('/rel', { kind: 'node', installCmd: null })).toBeNull();
  });
});
