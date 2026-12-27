import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import type { MtlsStatus } from '@/api/auth';
import { ru } from '@/i18n';
import { mtlsTrialView, formatRemaining } from '../mtls-trial';

const SRC = resolve(import.meta.dirname, '../..');

const base: MtlsStatus = {
  enabled: true,
  active: true,
  caInitialised: true,
  hasClients: true,
  canEnable: true,
  clients: [],
  revoked: [],
  blockers: [],
  paths: {
    ca: '/etc/frostdeploy/mtls/ca.crt',
    bundle: '/etc/frostdeploy/mtls/trusted-clients.pem',
  },
  trial: null,
};

const NOW = 1_800_000_000_000;

describe('formatRemaining', () => {
  it('минуты и секунды', () => {
    expect(formatRemaining(9 * 60_000 + 40_000)).toBe('9 мин 40 с');
  });

  it('меньше минуты — только секунды', () => {
    expect(formatRemaining(40_000)).toBe('40 с');
  });

  it('округляет ВВЕРХ: пока время есть, ноль не показывается', () => {
    // Показать «0 с», когда осталось полсекунды, значит торопить человека, у
    // которого рукопожатие и так может не пройти.
    expect(formatRemaining(1)).toBe('1 с');
    expect(formatRemaining(1500)).toBe('2 с');
  });

  it('нечего отсчитывать — пусто, а не «0 с»', () => {
    expect(formatRemaining(0)).toBe('');
    expect(formatRemaining(-5000)).toBe('');
  });
});

describe('mtlsTrialView', () => {
  it('без испытания — никакого баннера', () => {
    expect(mtlsTrialView(base, NOW).state).toBe('none');
    expect(mtlsTrialView(undefined, NOW).state).toBe('none');
  });

  it('идущее окно зовёт подтвердить и показывает остаток', () => {
    const view = mtlsTrialView(
      { ...base, trial: { until: NOW + 5 * 60_000, remainingMs: 5 * 60_000, expired: false } },
      NOW,
    );
    expect(view.state).toBe('pending');
    expect(view.remainingLabel).toBe('5 мин 0 с');
    expect(view.description).toMatch(/НОВОЙ вкладке/);
    // Ловушка, ради которой всё и делается: подтверждение из туннеля.
    expect(view.description).toMatch(/туннель/i);
  });

  /**
   * Ключевой кейс: ответ мог прийти минуту назад и с тех пор лежать в кэше
   * react-query. Отсчёт, считающий присланный `remainingMs`, стоял бы на
   * месте — то есть врал бы в момент, когда цена ошибки максимальна.
   */
  it('отсчёт идёт от дедлайна, а не от присланного остатка', () => {
    const trial = { until: NOW + 5 * 60_000, remainingMs: 5 * 60_000, expired: false };
    const view = mtlsTrialView({ ...base, trial }, NOW + 60_000);
    expect(view.remainingLabel).toBe('4 мин 0 с');
  });

  it('дедлайн прошёл — состояние «откачено», даже если сервер ещё пишет expired:false', () => {
    // Сервер отвечает по своим часам, браузер живёт по своим; отставание
    // ответа не должно рисовать бодрый обратный отсчёт на уже погасшем гейте.
    const trial = { until: NOW - 1, remainingMs: 0, expired: false };
    const view = mtlsTrialView({ ...base, trial }, NOW);
    expect(view.state).toBe('expired');
    expect(view.remainingLabel).toBe('');
    expect(view.title).toMatch(/откачена/i);
  });

  it('серверный expired побеждает, даже если часы браузера отстают', () => {
    const trial = { until: NOW + 60_000, remainingMs: 0, expired: true };
    expect(mtlsTrialView({ ...base, trial }, NOW).state).toBe('expired');
  });
});

describe('F-10: карточка mTLS действительно показывает баннер и кнопку', () => {
  const page = readFileSync(join(SRC, 'pages/security.tsx'), 'utf8');

  it('страница берёт состояние из чистого модуля', () => {
    expect(page).toContain("from '@/lib/mtls-trial'");
    expect(page).toContain('mtlsTrialView(');
  });

  it('во время испытания предлагается ПОДТВЕРДИТЬ, а не «включить» ещё раз', () => {
    // Волна 5: подпись кнопки уехала в словарь, поэтому проверяем ДВЕ вещи —
    // что кнопка на странице есть и что её текст остался «Подтвердить».
    // Искать слово только в `.tsx` теперь значило бы зелёный тест на пустом
    // месте: строки там нет ни при какой поломке.
    expect(page).toContain("t('platformSecurityMtlsConfirm')");
    expect(ru.platformSecurityMtlsConfirm).toBe('Подтвердить');
  });

  it('инструкция отката названа прямо в карточке', () => {
    // Она читается ровно тогда, когда доки открыть неоткуда: тот же довод,
    // что у блока «Как устроен доступ к этой панели» ниже на странице.
    // Команда остаётся в разметке (её набирают в терминале), текст вокруг —
    // в словаре.
    expect(page).toMatch(/ssh -L/);
    expect(page).toContain("t('platformSecurityTunnelAfter')");
    expect(ru.platformSecurityTunnelAfter).toMatch(/Выключить проверку/);
    expect(ru.platformSecurityMtlsDisableButton).toBe('Выключить проверку');
  });
});
