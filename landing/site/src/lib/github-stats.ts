/**
 * Цифры репозитория, запечённые на сборке (`scripts/fetch-github-stats.mjs`
 * → `src/data/github.json`). Здесь — только чтение и решения о показе.
 *
 * ПОЧЕМУ ЗВЁЗДЫ ПОКАЗЫВАЮТСЯ НЕ ВСЕГДА. Счётчик работает в обе стороны:
 * «★ 2400» убеждает, «★ 3» убеждает в обратном — и активнее, чем отсутствие
 * бейджа. Порог `SITE.starsMin` держит это решение в конфиге, а не в чьей-то
 * голове: перевалило — появилось само, менять код не надо.
 *
 * ЧТО ПОКАЗЫВАЕТСЯ ВСЕГДА — последний релиз и темп релизов. Это сильная цифра
 * уже сегодня: 60 релизов за 30 дней говорят «проект живой» громче любых
 * прилагательных, и говорят это ровно там, где посетитель решает, ставить ли
 * чужой софт на свой сервер.
 */
import { SITE } from '../config/site';
import raw from '../data/github.json';

export interface GithubStats {
  /** Тег последнего релиза как есть: `v0.3.9`. */
  tag: string;
  /** Он же без ведущей `v` — для текста «версия 0.3.9». */
  version: string;
  publishedAt: string;
  stars: number;
  /** Сколько релизов вышло за `windowDays`. */
  releasesInWindow: number;
  windowDays: number;
  /** Когда цифры сняты. По нему видно, что сборка идёт со старым фолбэком. */
  fetchedAt: string;
}

export const GITHUB: GithubStats = raw;

/** Показывать ли бейдж звёзд. */
export function showStars(stats: GithubStats = GITHUB): boolean {
  return stats.stars >= SITE.starsMin;
}

/**
 * Дата релиза человеческой строкой. Локаль передаётся явно: на английской
 * версии сайта «31 августа 2026 г.» выглядит как опечатка, а не как дата.
 */
export function releaseDate(locale: string, stats: GithubStats = GITHUB): string {
  const formatted = new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : 'ru-RU', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(new Date(stats.publishedAt));
  // Русский формат Intl заканчивается на « г.», и следом за ним точка
  // предложения давала «2026 г..». Убираем хвост: дата стоит в середине фразы,
  // а не отдельной строкой, где «г.» было бы уместно.
  return formatted.replace(/\s*г\.$/, '');
}

/** Сколько дней прошло с момента, когда цифры снимали. */
export function ageInDays(stats: GithubStats = GITHUB, now = Date.now()): number {
  return Math.floor((now - new Date(stats.fetchedAt).getTime()) / 86_400_000);
}
