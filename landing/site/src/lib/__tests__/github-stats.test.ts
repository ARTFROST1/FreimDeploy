/**
 * Цифры репозитория, запечённые в `src/data/github.json`.
 *
 * Файл пишет `scripts/fetch-github-stats.mjs` и он же коммитится как фолбэк:
 * сборка не имеет права упасть из-за недоступного GitHub API. Тест стережёт
 * ровно то, что фолбэк ломает молча, — форму данных и порог показа звёзд.
 */
import { describe, expect, it } from 'vitest';
import { GITHUB, ageInDays, releaseDate, showStars } from '../github-stats';
import { SITE } from '../../config/site';

describe('цифры GitHub', () => {
  it('форма данных цела — иначе шапка и блок установки печатают undefined', () => {
    expect(GITHUB.tag).toMatch(/^v\d+\.\d+\.\d+/);
    expect(GITHUB.version).toBe(GITHUB.tag.replace(/^v/, ''));
    expect(Number.isFinite(GITHUB.stars)).toBe(true);
    expect(GITHUB.releasesInWindow).toBeGreaterThan(0);
    expect(GITHUB.windowDays).toBeGreaterThan(0);
    expect(Number.isNaN(Date.parse(GITHUB.publishedAt))).toBe(false);
    expect(Number.isNaN(Date.parse(GITHUB.fetchedAt))).toBe(false);
  });

  it('снимок не из будущего — иначе часы сборщика врут и «свежесть» бессмысленна', () => {
    expect(ageInDays(GITHUB)).toBeGreaterThanOrEqual(0);
  });

  it('звёзды показываются строго от порога и ни одной раньше', () => {
    expect(showStars({ ...GITHUB, stars: SITE.starsMin - 1 })).toBe(false);
    expect(showStars({ ...GITHUB, stars: SITE.starsMin })).toBe(true);
    expect(showStars({ ...GITHUB, stars: SITE.starsMin + 100 })).toBe(true);
  });

  it('дата релиза локализуется, а не печатается ISO-строкой', () => {
    const ru = releaseDate('ru');
    const en = releaseDate('en');
    expect(ru).not.toContain('T');
    // «31 августа 2026 г.» + точка предложения давали «2026 г..».
    expect(ru.endsWith('г.'), `дата тянет за собой « г.»: ${ru}`).toBe(false);
    expect(ru).toMatch(/\d{4}/);
    expect(en).toMatch(/\d{4}/);
    expect(en).not.toBe(ru);
  });
});
