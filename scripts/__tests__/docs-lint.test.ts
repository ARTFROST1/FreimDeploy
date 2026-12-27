// Док-линтер: машинная страховка графа документации.
// Контракт описан в docs/superpowers/specs/2026-08-13-agent-docs-graph-design.md:
//  A. у активных доков есть шапка (обновлено / связано, пути существуют);
//  B. относительные markdown-ссылки резолвятся;
//  C. пути кода в docs/map/*.md существуют В РЕПОЗИТОРИИ (спрашиваем git, а не диск);
//  D. каждая карта упомянута в docs/map/README.md.
// Никаких внешних зависимостей: доки должен уметь чинить любой агент по
// сообщению вида «файл: проблема», не раскапывая реализацию.
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

/**
 * Правило C спрашивает у git, а не у файловой системы, — и вот почему.
 *
 * Раньше оно проверяло путь через `existsSync`, то есть отвечало по состоянию
 * КОНКРЕТНОЙ машины. На машине разработчика, где хоть раз запускали
 * `pnpm build:panel`, сборочный `ui/dist` лежит на диске и проверка проходит; на
 * чистом чекауте CI его нет, и та же правка валит релиз. Так и случилось при
 * выпуске v0.3.0: карта интерфейса получила упоминание `ui/dist`, локально всё
 * было зелено, а сборка релиза упала на док-линтере.
 *
 * Обратная сторона той же ошибки тише и хуже: файл, который забыли добавить в
 * git, локально существует — и линтер молча одобрял ссылку на путь, которого в
 * репозитории нет ни у кого, кроме автора.
 *
 * Поэтому источник истины — git: путь должен быть отслеживаемым файлом или
 * каталогом. Сборочные артефакты (то, что git игнорирует) — законное
 * исключение: их не существует до сборки ни у кого, проверять там нечего.
 */
const tracked = new Set(
  execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\n')
    .filter(Boolean),
);

const trackedDirs = new Set<string>();
for (const file of tracked) {
  let dir = path.posix.dirname(file);
  while (dir && dir !== '.') {
    trackedDirs.add(dir);
    dir = path.posix.dirname(dir);
  }
}

/**
 * Путь, который git намеренно игнорирует, — сборочный артефакт, а не опечатка.
 *
 * Спрашиваем ОБЕИМИ формами, и это не перестраховка. Шаблон вида `dist/` в
 * .gitignore матчит только каталоги, а каталог ли путь, `git check-ignore`
 * определяет по диску. На собранной машине `ui/dist` существует и матчится, на
 * чистом чекауте CI его нет — и тот же путь объявляется неигнорируемым. Ровно
 * на этом упала вторая попытка выпустить v0.3.0, уже ПОСЛЕ того, как правило C
 * перевели с диска на git: машинозависимость просто переехала внутрь
 * check-ignore.
 *
 * Форма с завершающим слэшем говорит git «это каталог» явно и от диска не
 * зависит. Поведение запиннено тестом ниже.
 */
function generated(rel: string): boolean {
  for (const form of [`${rel}/`, rel]) {
    try {
      execFileSync('git', ['check-ignore', '-q', '--no-index', form], {
        cwd: ROOT,
        stdio: 'ignore',
      });
      return true;
    } catch {
      /* следующая форма */
    }
  }
  return false;
}

// Летопись (замороженные тексты): шапка не требуется, ссылки не проверяются.
const FROZEN = [
  'docs/archive/',
  'docs/testing/archive/',
  'docs/superpowers/plans/',
  'docs/superpowers/specs/',
];

function walkMd(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walkMd(full));
    else if (name.endsWith('.md')) out.push(full);
  }
  return out;
}

/** Активные доки как пути от корня репо с прямыми слэшами. */
const activeDocs = walkMd(path.join(ROOT, 'docs'))
  .map((f) => path.relative(ROOT, f).split(path.sep).join('/'))
  .filter((rel) => !FROZEN.some((p) => rel.startsWith(p)))
  .sort();

const read = (rel: string) => readFileSync(path.join(ROOT, rel), 'utf8');

/** Убрать fenced-блоки (``` / ~~~): примеры кода — не часть графа. */
function stripFences(text: string): string {
  let inFence = false;
  return text
    .split('\n')
    .filter((line) => {
      if (/^\s*(```|~~~)/.test(line)) {
        inFence = !inFence;
        return false;
      }
      return !inFence;
    })
    .join('\n');
}

const stripInlineCode = (text: string) => text.replace(/`[^`\n]*`/g, '');

interface Frontmatter {
  updated: string | null;
  linked: string[];
}

/** Простой построчный парсер шапки; yaml-библиотека здесь не нужна. */
function parseFrontmatter(text: string): Frontmatter | null {
  const lines = text.split('\n');
  if (lines[0]?.trim() !== '---') return null;
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === '---');
  if (end < 0) return null;
  const fm: Frontmatter = { updated: null, linked: [] };
  let inLinked = false;
  for (const line of lines.slice(1, end)) {
    const kv = line.match(/^(\S[^:]*):\s*(.*)$/);
    if (kv) {
      inLinked = kv[1] === 'связано';
      if (kv[1] === 'обновлено') fm.updated = kv[2].trim();
    } else if (inLinked) {
      const item = line.match(/^\s+-\s+(.+)$/);
      if (item) fm.linked.push(item[1].trim());
    }
  }
  return fm;
}

describe('док-линтер (правила из спеки agent-docs-graph)', () => {
  it('A. у каждого активного дока есть шапка: обновлено (ISO-дата) и связано (существующие пути от корня)', () => {
    const errors: string[] = [];
    for (const doc of activeDocs) {
      const fm = parseFrontmatter(read(doc));
      if (!fm) {
        errors.push(`${doc}: нет frontmatter-шапки (--- обновлено/связано ---)`);
        continue;
      }
      if (!fm.updated || !/^\d{4}-\d{2}-\d{2}$/.test(fm.updated))
        errors.push(`${doc}: «обновлено» отсутствует или не ISO-дата (YYYY-MM-DD)`);
      if (fm.linked.length === 0)
        errors.push(`${doc}: «связано» пуст — у активного дока должно быть хотя бы одно ребро`);
      for (const link of fm.linked)
        if (!existsSync(path.join(ROOT, link)))
          errors.push(`${doc}: «связано» указывает на несуществующий путь ${link}`);
    }
    expect(errors).toEqual([]);
  });

  it('B. относительные markdown-ссылки в активных доках резолвятся', () => {
    const errors: string[] = [];
    for (const doc of activeDocs) {
      const body = stripInlineCode(stripFences(read(doc)));
      for (const m of body.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) {
        let target = m[1].trim().split(/\s+/)[0];
        if (/^(https?:|mailto:|tel:|data:|#)/.test(target)) continue;
        target = target.split('#')[0];
        if (!target) continue;
        try {
          target = decodeURIComponent(target);
        } catch {
          /* оставить как есть */
        }
        const resolved = path.resolve(ROOT, path.dirname(doc), target);
        if (!existsSync(resolved)) errors.push(`${doc}: битая ссылка → ${m[1]}`);
      }
    }
    expect(errors).toEqual([]);
  });

  it('C. ответ не зависит от того, собран ли проект', () => {
    // Пин на поведение git, от которого зависит правило C. Каталогов сборки на
    // чистом чекауте не существует, а шаблоны вида `dist/` матчат ТОЛЬКО
    // каталоги — и каталог ли путь, git определяет по диску. Поэтому спрашивать
    // надо формой с завершающим слэшем: она сообщает git о каталоге явно.
    // Если это когда-нибудь изменится, пусть падает здесь, а не в день релиза.
    const tmp = mkdtempSync(path.join(tmpdir(), 'fd-docslint-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: tmp });
      writeFileSync(path.join(tmp, '.gitignore'), 'dist/\n');
      const ignored = (arg: string) => {
        try {
          execFileSync('git', ['check-ignore', '-q', '--no-index', arg], {
            cwd: tmp,
            stdio: 'ignore',
          });
          return true;
        } catch {
          return false;
        }
      };
      // Каталога на диске НЕТ — как на чистом чекауте.
      expect(ignored('ui/dist/')).toBe(true);
      expect(ignored('ui/dist')).toBe(false); // ← та самая ловушка
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('C. пути кода, упомянутые в docs/map/*.md, существуют', () => {
    const errors: string[] = [];
    const maps = activeDocs.filter((d) => d.startsWith('docs/map/'));
    const pathLike = /^(server|packages|ui|client-portal|scripts|build|docs|\.github)\/\S*$/;
    for (const doc of maps) {
      const body = stripFences(read(doc));
      for (const m of body.matchAll(/`([^`\n]+)`/g)) {
        const token = m[1].trim();
        if (!pathLike.test(token) || token.includes('*')) continue;
        const clean = token
          .replace(/:[\d,:–-]+$/, '') // отрезать `file.ts:123`
          .replace(/\/+$/, ''); // каталоги в картах пишут со слэшем: `server/src/`
        if (tracked.has(clean) || trackedDirs.has(clean)) continue;
        if (generated(clean)) continue;
        errors.push(`${doc}: путь \`${token}\` не существует в репозитории`);
      }
    }
    expect(errors).toEqual([]);
  });

  it('D. каждая карта docs/map/*.md упомянута в хабе docs/map/README.md', () => {
    const hubPath = path.join(ROOT, 'docs/map/README.md');
    const maps = activeDocs.filter((d) => d.startsWith('docs/map/') && d !== 'docs/map/README.md');
    if (maps.length === 0) return; // карт ещё нет — правило спит
    const hub = existsSync(hubPath) ? readFileSync(hubPath, 'utf8') : '';
    const errors = maps
      .filter((d) => !hub.includes(path.basename(d)))
      .map((d) => `docs/map/README.md: карта ${d} не упомянута в хабе`);
    expect(errors).toEqual([]);
  });
});
