import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';

import { ru } from '@/i18n';
import { secretEditLabel, secretFieldLabel, secretSubmitLabel } from '../secret-field';

const SRC = resolve(import.meta.dirname, '../..');

/**
 * QA F-16: «Изменить» рядом с прочерком. Пустое поле нечего менять — там
 * ДОБАВЛЯЮТ. Тот же разбор уже сделан у домена платформы (`isIp` →
 * «Добавить домен»), просто он не был выражен одним правилом.
 */
describe('подписи у необязательного секрета', () => {
  it('кнопка рядом со значением', () => {
    expect(secretEditLabel(true)).toBe('Изменить');
    expect(secretEditLabel(false)).toBe('Добавить');
  });

  it('кнопка отправки формы', () => {
    expect(secretSubmitLabel(true, 'PAT')).toBe('Обновить PAT');
    expect(secretSubmitLabel(false, 'PAT')).toBe('Сохранить PAT');
  });

  it('подпись поля ввода', () => {
    expect(secretFieldLabel(true, 'Personal Access Token')).toBe('Новый Personal Access Token');
    expect(secretFieldLabel(false, 'Personal Access Token')).toBe('Personal Access Token');
  });
});

describe('QA F-16: секция GitHub на /settings не предлагает «изменить» пустоту', () => {
  // Задача 2.4 (ИА панели): `GitHubSection` переехала из `pages/platform-settings.tsx`
  // в `components/settings-github-section.tsx` — та же операция, что уже
  // проделана с `DomainSection` ниже.
  const src = readFileSync(resolve(SRC, 'components/settings-github-section.tsx'), 'utf8');
  // Задача 2.2 (ИА панели): `DomainSection` переехала в отдельный файл
  // компонента — тот же приём, что уже применён к `CardSkeleton`/`ServerSection`.
  const domainSrc = readFileSync(resolve(SRC, 'components/settings-domain-section.tsx'), 'utf8');

  /** Кусок файла от объявления функции до следующей функции верхнего уровня. */
  function section(fileSrc: string, name: string): string {
    const start = fileSrc.indexOf(`function ${name}(`);
    expect(start).toBeGreaterThan(-1);
    const rest = fileSrc.slice(start + 1);
    const end = rest.indexOf('\nfunction ');
    return end === -1 ? rest : rest.slice(0, end);
  }

  const github = section(src, 'GitHubSection');

  it('подписи берутся из хелпера, а не зашиты в JSX', () => {
    expect(src).toContain("from '@/lib/secret-field'");
    expect(github).toContain('secretEditLabel(patStored)');
    expect(github).not.toMatch(/>\s*Изменить\s*</);
  });

  it('подписи формы тоже зависят от того, есть ли сохранённый токен', () => {
    expect(github).toContain('secretSubmitLabel(patStored');
    expect(github).toContain('secretFieldLabel(patStored');
    expect(github).not.toMatch(/>\s*Обновить PAT\s*</);
  });

  it('домен платформы предлагает «Добавить домен», когда домена нет', () => {
    // Уже так и было — фиксируем, чтобы правило не разъехалось по секциям.
    // Волна 5: подпись уехала в словарь, поэтому проверка стала двойной —
    // развилка по `isIp` в секции и текст под ключом. Оставить только первую
    // половину значило бы разрешить подставить туда любую другую строку.
    expect(section(domainSrc, 'DomainSection')).toContain("isIp ? t('platformSettingsAddDomain')");
    expect(ru.platformSettingsAddDomain).toBe('Добавить домен');
  });
});
