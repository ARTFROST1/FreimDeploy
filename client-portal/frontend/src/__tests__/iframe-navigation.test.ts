import { describe, it, expect } from 'vitest';
import { isPageChange } from '../lib/iframe-navigation';

describe('isPageChange — что считать настоящим переходом (CMS-F8)', () => {
  it('тот же адрес — не переход: `url` пришёл в ответ на наш же init', () => {
    expect(isPageChange('/katalog/', '/katalog/')).toBe(false);
  });

  it('другой адрес — переход', () => {
    expect(isPageChange('/about/', '/katalog/')).toBe(true);
  });

  it('неразобранный адрес считаем переходом: где мы — неизвестно', () => {
    expect(isPageChange(null, '/katalog/')).toBe(true);
  });

  it('различает адреса, отличающиеся только слэшем в конце', () => {
    expect(isPageChange('/katalog', '/katalog/')).toBe(true);
  });

  it('стартовое состояние: корень против корня — не переход', () => {
    expect(isPageChange('/', '/')).toBe(false);
  });
});
