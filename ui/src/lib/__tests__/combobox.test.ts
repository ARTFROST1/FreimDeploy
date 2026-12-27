import { describe, it, expect } from 'vitest';

import {
  COMBOBOX_VISIBLE_LIMIT,
  branchComboboxOptions,
  comboboxDisplayLabel,
  filterComboboxOptions,
  manualComboboxEntry,
  repoComboboxOptions,
  repoUrlFromFullName,
  type ComboboxOption,
} from '../combobox';

const opts = (...labels: string[]): ComboboxOption[] =>
  labels.map((label) => ({ value: label, label }));

describe('filterComboboxOptions', () => {
  it('пустой запрос — весь список', () => {
    const result = filterComboboxOptions(opts('main', 'develop'), '   ');
    expect(result.visible.map((o) => o.label)).toEqual(['main', 'develop']);
    expect(result.hidden).toBe(0);
  });

  it('ищет подстрокой без регистра', () => {
    const result = filterComboboxOptions(opts('main', 'feature/Login', 'release'), 'LOG');
    expect(result.visible.map((o) => o.label)).toEqual(['feature/Login']);
  });

  it('ищет и по значению, а не только по подписи', () => {
    const result = filterComboboxOptions(
      [{ value: 'https://github.com/acme/shop', label: 'acme/shop' }],
      'github.com',
    );
    expect(result.visible).toHaveLength(1);
  });

  it('совпадение в НАЧАЛЕ подписи поднимается наверх', () => {
    // Дефект ради которого правило и заведено: список приходит отсортированным
    // по владельцу, и `acme/shop` тонул под `acme/webshop-legacy`.
    const result = filterComboboxOptions(opts('acme/webshop-legacy', 'shop-api', 'shop'), 'shop');
    expect(result.visible.map((o) => o.label)).toEqual(['shop-api', 'shop', 'acme/webshop-legacy']);
  });

  it('обрезает по лимиту и ЧЕСТНО считает остаток', () => {
    const many = opts(...Array.from({ length: 70 }, (_, i) => `repo-${i}`));
    const result = filterComboboxOptions(many, '', 50);
    expect(result.visible).toHaveLength(50);
    expect(result.hidden).toBe(20);
  });

  it('лимит по умолчанию — 50', () => {
    expect(COMBOBOX_VISIBLE_LIMIT).toBe(50);
    const many = opts(...Array.from({ length: 51 }, (_, i) => `repo-${i}`));
    expect(filterComboboxOptions(many, '').visible).toHaveLength(COMBOBOX_VISIBLE_LIMIT);
  });
});

describe('manualComboboxEntry', () => {
  it('пустой запрос — предлагать нечего', () => {
    expect(manualComboboxEntry('  ', opts('main'))).toBeNull();
  });

  it('текста нет в списке — предлагаем взять как есть', () => {
    expect(manualComboboxEntry(' hotfix/urgent ', opts('main'))).toBe('hotfix/urgent');
  });

  it('такое значение уже есть — второго входа в ту же строку не делаем', () => {
    expect(manualComboboxEntry('MAIN', opts('main'))).toBeNull();
  });

  it('узнаёт себя и по подписи, когда значение — полный URL', () => {
    const repos = repoComboboxOptions([{ fullName: 'acme/shop', private: false }]);
    expect(manualComboboxEntry('acme/shop', repos)).toBeNull();
    expect(manualComboboxEntry('https://github.com/acme/shop', repos)).toBeNull();
    expect(manualComboboxEntry('acme/other', repos)).toBe('acme/other');
  });
});

describe('comboboxDisplayLabel', () => {
  it('пусто — выбора нет', () => {
    expect(comboboxDisplayLabel('', opts('main'))).toBeNull();
  });

  it('значение из списка показывается его подписью', () => {
    const repos = repoComboboxOptions([{ fullName: 'acme/shop', private: true }]);
    expect(comboboxDisplayLabel('https://github.com/acme/shop', repos)).toEqual({
      label: 'acme/shop',
      known: true,
    });
  });

  it('значение вне списка показывается КАК ЕСТЬ, а не как пустое поле', () => {
    // Репозиторий вне установки App или не-GitHub хостинг — законный ввод;
    // «Выберите репозиторий» на непустой форме было бы враньём.
    expect(comboboxDisplayLabel('https://gitlab.com/acme/shop', [])).toEqual({
      label: 'https://gitlab.com/acme/shop',
      known: false,
    });
  });
});

describe('repoComboboxOptions', () => {
  it('значение — тот же URL, который владелец вставлял руками', () => {
    // `canNext` мастера пускает дальше только URL с github.com — `fullName`
    // сюда отдавать нельзя, форма отвергла бы собственную подсказку.
    expect(repoUrlFromFullName('acme/shop')).toBe('https://github.com/acme/shop');
    expect(repoComboboxOptions([{ fullName: 'acme/shop', private: false }])).toEqual([
      { value: 'https://github.com/acme/shop', label: 'acme/shop' },
    ]);
  });

  it('приватный репозиторий помечен', () => {
    expect(repoComboboxOptions([{ fullName: 'acme/secret', private: true }])[0]?.hint).toBe(
      'приватный',
    );
  });
});

describe('branchComboboxOptions', () => {
  it('ветка по умолчанию помечена, остальные — нет', () => {
    expect(branchComboboxOptions(['main', 'dev'], 'main')).toEqual([
      { value: 'main', label: 'main', hint: 'по умолчанию' },
      { value: 'dev', label: 'dev' },
    ]);
  });

  it('без известной ветки по умолчанию подписей нет', () => {
    expect(branchComboboxOptions(['main'])).toEqual([{ value: 'main', label: 'main' }]);
  });
});
