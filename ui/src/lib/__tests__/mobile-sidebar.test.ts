import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * Замок на мобильный оверлей навигации.
 *
 * Форма намеренно та же, что на десктопе (гамбургер → выезжающая панель):
 * нижний таб-бар рассматривался и отклонён — расхождение мобильного и
 * десктопного сценария дороже выигрыша в удобстве. Замок держит именно
 * доводку, а не форму.
 *
 * `viewport-fit=cover` — предусловие всего остального: без него `env(safe-area-inset-*)`
 * возвращает ноль, и правка отступов выглядит сделанной, ничего не делая.
 */
const REPO = resolve(import.meta.dirname, '../../../..');
const PANEL_HTML = readFileSync(resolve(REPO, 'ui/index.html'), 'utf8');
const PORTAL_HTML = readFileSync(resolve(REPO, 'client-portal/frontend/index.html'), 'utf8');
const LAYOUT = readFileSync(resolve(REPO, 'ui/src/components/app-layout.tsx'), 'utf8');
const SIDEBAR = readFileSync(resolve(REPO, 'ui/src/components/sidebar.tsx'), 'utf8');

describe('мобильный сайдбар', () => {
  it('обе оболочки просят viewport-fit=cover — иначе env(safe-area-*) равен нулю', () => {
    expect(PANEL_HTML).toContain('viewport-fit=cover');
    expect(PORTAL_HTML).toContain('viewport-fit=cover');
  });

  it('ширина панели — доля экрана, а не фиксированные 240 px', () => {
    expect(SIDEBAR).not.toContain("mode === 'mobile' ? 'w-60'");
    expect(SIDEBAR).toMatch(/w-\[\d+%\]/);
  });

  it('контент под оверлеем размывается', () => {
    expect(LAYOUT).toContain('backdrop-blur');
  });

  it('оверлей закрывается по Escape', () => {
    expect(LAYOUT).toContain('Escape');
  });

  /**
   * document.body тут ни при чём: оболочка панели — `<div className="flex
   * h-screen overflow-hidden">`, она не скроллится никогда. Реальный
   * скролл-контейнер — `<main>` ниже; замок держит именно его, а не
   * произвольные подстроки 'overflow' / 'document.body.style', которые
   * удостоверяли бы no-op на body и молчали при откате правки.
   */
  it('реальный скролл-контейнер (<main>) блокируется, пока открыт мобильный оверлей', () => {
    const match = /<main\s+className=\{([\s\S]*?)\}>/.exec(LAYOUT);
    expect(
      match,
      '<main> должен получать className выражением, реагирующим на состояние оверлея',
    ).not.toBeNull();
    const expr = match![1];
    expect(expr).toContain('overflow-hidden');
    expect(expr).toMatch(/mobileOverlayOpen|isOpen/);
    expect(LAYOUT).not.toContain('document.body.style.overflow');
  });

  it('шапка и панель учитывают безопасные зоны', () => {
    expect(LAYOUT + SIDEBAR).toContain('safe-area-inset');
  });

  /**
   * Radix DismissableLayer слушает Escape на document в CAPTURE-фазе и не
   * зовёт stopPropagation() — нажатие всё равно доходит до нашего
   * bubble-обработчика. Без охранника на `paletteOpen` одно нажатие Escape,
   * пока и мобильный оверлей, и ⌘K-палитра открыты одновременно (палитра —
   * единственный ДРУГОЙ Radix-слой, до которого можно добраться из этого
   * состояния: глобальный обработчик ⌘K безусловный и не смотрит на
   * сайдбар), закрывало бы оба слоя разом.
   */
  it('Escape не закрывает сайдбар, если поверх открыта ⌘K-палитра (Radix Escape доходит и до нашего слоя)', () => {
    const match = /function handleEscape\(e: KeyboardEvent\) \{[\s\S]*?\n {4}\}/.exec(LAYOUT);
    expect(match, 'handleEscape должен быть объявлен именованной функцией').not.toBeNull();
    const body = match![0];

    expect(body).toContain('paletteOpen');
    // Порядок важен: охранник обязан оборвать обработчик ДО sidebar.close() —
    // иначе он ничего не охраняет.
    expect(body.indexOf('paletteOpen')).toBeLessThan(body.indexOf('sidebar.close()'));
  });
});
