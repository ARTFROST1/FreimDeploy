// Хелперы SiteFavicon: адрес скачанной иконки и буквенный фолбэк.
// Прежний faviconUrl (прямой https://<domain>/favicon.ico из браузера) убран
// вместе со своими тестами: панель теперь скачивает иконку сама и отдаёт со
// своего origin — см. ui/src/lib/site-favicon.ts, шапка.
import { describe, expect, it } from 'vitest';
import { projectFaviconSrc, projectInitials } from '../site-favicon';

describe('projectFaviconSrc', () => {
  it('строит адрес роута панели по id проекта', () => {
    expect(projectFaviconSrc('shop')).toBe('/api/projects/shop/favicon');
  });

  it('экранирует id — он попадает в путь', () => {
    expect(projectFaviconSrc('a/b')).toBe('/api/projects/a%2Fb/favicon');
  });

  it('null для пустого id: запрос не должен уходить вовсе', () => {
    expect(projectFaviconSrc('')).toBeNull();
    expect(projectFaviconSrc('   ')).toBeNull();
  });
});

describe('projectInitials', () => {
  it('берёт первые буквы двух слов', () => {
    expect(projectInitials('My Site')).toBe('MS');
  });

  it('берёт первые два символа однословного имени', () => {
    expect(projectInitials('amazon')).toBe('AM');
  });

  it('работает с кириллицей — два слова', () => {
    expect(projectInitials('Мой Сайт')).toBe('МС');
  });

  it('работает с кириллицей — одно слово', () => {
    expect(projectInitials('Апельсин')).toBe('АП');
  });

  it('одна буква — возвращает её одну, заглавной', () => {
    expect(projectInitials('а')).toBe('А');
  });

  it('схлопывает повторяющиеся пробелы между словами', () => {
    expect(projectInitials('  multiple   spaces  here')).toBe('MS');
  });

  it('пустая строка → пустая строка', () => {
    expect(projectInitials('')).toBe('');
  });

  it('строка из одних пробелов → пустая строка', () => {
    expect(projectInitials('   ')).toBe('');
  });

  it('дефис в однословном имени не считается разделителем', () => {
    expect(projectInitials('single-word')).toBe('SI');
  });
});
