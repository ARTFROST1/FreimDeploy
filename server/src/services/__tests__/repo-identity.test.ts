/**
 * §4.3 — самолечение имени репозитория.
 *
 * Разбираемый случай: репозиторий перенесли на другой аккаунт, GitHub шлёт
 * пуши уже под новым именем, а в проекте записано прежнее. Числовой id при
 * переносе не меняется — он и есть та ниточка, по которой панель узнаёт свой
 * репозиторий в чужом имени.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { resolve } from 'node:path';
import * as schema from '@fd/db';
import { servers, projects } from '@fd/db';
import type { DbClient } from '@fd/db';
import {
  healRenamedProjects,
  rememberGithubRepoId,
  backfillRepoIdentities,
} from '../repo-identity.js';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  db.insert(servers).values({ id: 's1', name: 's1', host: '127.0.0.1', isLocal: true }).run();
  return db;
}

function addProject(
  db: DbClient,
  id: string,
  repoUrl: string,
  opts: { githubRepoId?: number; autoDeploy?: boolean } = {},
) {
  db.insert(projects)
    .values({
      id,
      name: id,
      serverId: 's1',
      repoUrl,
      kind: 'node',
      baseDir: `/srv/${id}`,
      serviceName: `fd-${id}`,
      githubRepoId: opts.githubRepoId ?? null,
      autoDeploy: opts.autoDeploy ?? true,
    })
    .run();
}

function repoUrlOf(db: DbClient, id: string) {
  return db
    .select()
    .from(projects)
    .all()
    .find((p) => p.id === id)!.repoUrl;
}

describe('healRenamedProjects', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
  });

  it('узнаёт перенесённый репозиторий по id и приводит repo_url к новому имени', () => {
    addProject(db, 'les-mubles', 'https://github.com/ARTFROST1/Les-Mubles', { githubRepoId: 777 });

    const out = healRenamedProjects(db, { repoId: 777, fullName: 'rts696/les-mubles' });

    expect(out.projects.map((p) => p.id)).toEqual(['les-mubles']);
    expect(out.healed).toEqual([
      {
        id: 'les-mubles',
        name: 'les-mubles',
        from: 'https://github.com/ARTFROST1/Les-Mubles',
        to: 'https://github.com/rts696/les-mubles',
      },
    ]);
    expect(repoUrlOf(db, 'les-mubles')).toBe('https://github.com/rts696/les-mubles');
  });

  it('возвращает проект с УЖЕ обновлённым repo_url — вызывающий деплоит новое имя, не старое', () => {
    addProject(db, 'p', 'https://github.com/old/name', { githubRepoId: 1 });

    const out = healRenamedProjects(db, { repoId: 1, fullName: 'new/name' });

    expect(out.projects[0]!.repoUrl).toBe('https://github.com/new/name');
  });

  it('имя совпадает — ничего не пишет и лечить нечего', () => {
    addProject(db, 'p', 'https://github.com/acme/shop', { githubRepoId: 5 });

    const out = healRenamedProjects(db, { repoId: 5, fullName: 'acme/shop' });

    expect(out.projects.map((p) => p.id)).toEqual(['p']);
    expect(out.healed).toEqual([]);
    expect(repoUrlOf(db, 'p')).toBe('https://github.com/acme/shop');
  });

  it('регистр и .git — не переименование: GitHub отдаёт каноничное имя, а сверка нечувствительна', () => {
    addProject(db, 'p', 'https://github.com/Acme/Shop.git', { githubRepoId: 5 });

    const out = healRenamedProjects(db, { repoId: 5, fullName: 'acme/shop' });

    expect(out.healed).toEqual([]);
    expect(repoUrlOf(db, 'p')).toBe('https://github.com/Acme/Shop.git');
  });

  it('чужие проекты не трогает — ни те, у кого id другой, ни те, у кого его нет', () => {
    addProject(db, 'mine', 'https://github.com/old/name', { githubRepoId: 10 });
    addProject(db, 'other', 'https://github.com/other/repo', { githubRepoId: 11 });
    addProject(db, 'unknown', 'https://github.com/old/name');

    const out = healRenamedProjects(db, { repoId: 10, fullName: 'new/name' });

    expect(out.projects.map((p) => p.id)).toEqual(['mine']);
    expect(repoUrlOf(db, 'other')).toBe('https://github.com/other/repo');
    // Совпадение по ИМЕНИ ничего не значит без id: этот проект мог смотреть в
    // одноимённый репозиторий другого владельца.
    expect(repoUrlOf(db, 'unknown')).toBe('https://github.com/old/name');
  });

  it('лечит все проекты на одном репозитории, включая выключенный автодеплой', () => {
    addProject(db, 'prod', 'https://github.com/old/name', { githubRepoId: 10 });
    addProject(db, 'staging', 'https://github.com/old/name', {
      githubRepoId: 10,
      autoDeploy: false,
    });

    const out = healRenamedProjects(db, { repoId: 10, fullName: 'new/name' });

    // Неверный URL — это неверный URL независимо от тумблера автодеплоя;
    // фильтрация «кого деплоить» живёт у вызывающего, не здесь.
    expect(out.healed.map((h) => h.id).sort()).toEqual(['prod', 'staging']);
    expect(repoUrlOf(db, 'staging')).toBe('https://github.com/new/name');
  });

  it('неразбираемое имя из payload не приводит к записи мусора в repo_url', () => {
    addProject(db, 'p', 'https://github.com/old/name', { githubRepoId: 10 });

    const out = healRenamedProjects(db, { repoId: 10, fullName: '   ' });

    expect(out.projects).toEqual([]);
    expect(out.healed).toEqual([]);
    expect(repoUrlOf(db, 'p')).toBe('https://github.com/old/name');
  });
});

describe('rememberGithubRepoId', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
  });

  function idOf(id: string) {
    return db
      .select()
      .from(projects)
      .all()
      .find((p) => p.id === id)!.githubRepoId;
  }

  it('заполняет пустой id у проектов на этот репозиторий, не глядя на регистр и .git', () => {
    addProject(db, 'a', 'https://github.com/Acme/Shop.git');
    addProject(db, 'b', 'git@github.com:acme/shop');

    expect(rememberGithubRepoId(db, { repoId: 99, fullName: 'acme/shop' })).toBe(2);
    expect(idOf('a')).toBe(99);
    expect(idOf('b')).toBe(99);
  });

  it('НЕ перезаписывает уже известный id — затереть его значило бы потерять личность', () => {
    addProject(db, 'a', 'https://github.com/acme/shop', { githubRepoId: 7 });

    expect(rememberGithubRepoId(db, { repoId: 99, fullName: 'acme/shop' })).toBe(0);
    expect(idOf('a')).toBe(7);
  });

  it('чужой репозиторий не задевает', () => {
    addProject(db, 'a', 'https://github.com/acme/shop');
    addProject(db, 'b', 'https://github.com/other/repo');

    rememberGithubRepoId(db, { repoId: 99, fullName: 'acme/shop' });
    expect(idOf('b')).toBeNull();
  });

  it('мусорное имя или дробный id ничего не пишут', () => {
    addProject(db, 'a', 'https://github.com/acme/shop');

    expect(rememberGithubRepoId(db, { repoId: 99, fullName: '  ' })).toBe(0);
    expect(rememberGithubRepoId(db, { repoId: 1.5, fullName: 'acme/shop' })).toBe(0);
    expect(idOf('a')).toBeNull();
  });
});

describe('backfillRepoIdentities — догоняющий засев для уже переехавшего парка', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
  });

  function rowOf(id: string) {
    return db
      .select()
      .from(projects)
      .all()
      .find((p) => p.id === id)!;
  }

  it('спрашивает по СТАРОМУ url, записывает id и лечит имя — ровно случай les-mubles', async () => {
    addProject(db, 'les-mubles', 'https://github.com/ARTFROST1/Les-Mubles');
    const asked: string[] = [];

    const report = await backfillRepoIdentities(db, async (repoUrl) => {
      asked.push(repoUrl);
      // GitHub следует за переносом: спросили старым адресом, ответил новым.
      return { repoId: 555, fullName: 'rts696/les-mubles' };
    });

    expect(asked).toEqual(['https://github.com/ARTFROST1/Les-Mubles']);
    expect(rowOf('les-mubles').githubRepoId).toBe(555);
    expect(rowOf('les-mubles').repoUrl).toBe('https://github.com/rts696/les-mubles');
    expect(report).toMatchObject({ asked: 1, learned: 1 });
    expect(report.healed.map((h) => h.id)).toEqual(['les-mubles']);
  });

  it('проект, который никуда не переезжал, получает только id — имя не трогается', async () => {
    addProject(db, 'p', 'https://github.com/acme/shop');

    const report = await backfillRepoIdentities(db, async () => ({
      repoId: 7,
      fullName: 'acme/shop',
    }));

    expect(rowOf('p').githubRepoId).toBe(7);
    expect(rowOf('p').repoUrl).toBe('https://github.com/acme/shop');
    expect(report.healed).toEqual([]);
  });

  it('уже выясненные проекты не спрашивает вовсе', async () => {
    addProject(db, 'known', 'https://github.com/acme/shop', { githubRepoId: 7 });
    let calls = 0;

    const report = await backfillRepoIdentities(db, async () => {
      calls++;
      return { repoId: 7, fullName: 'acme/shop' };
    });

    expect(calls).toBe(0);
    expect(report).toMatchObject({ asked: 0, learned: 0 });
  });

  it('несколько проектов на одном репозитории — один вопрос, оба вылечены', async () => {
    addProject(db, 'prod', 'https://github.com/old/name');
    addProject(db, 'staging', 'git@github.com:Old/Name.git');
    let calls = 0;

    await backfillRepoIdentities(db, async () => {
      calls++;
      return { repoId: 9, fullName: 'new/name' };
    });

    expect(calls).toBe(1);
    expect(rowOf('prod').repoUrl).toBe('https://github.com/new/name');
    expect(rowOf('staging').repoUrl).toBe('https://github.com/new/name');
  });

  it('GitHub недоступен — проект остаётся как был, исключение наружу не летит', async () => {
    addProject(db, 'p', 'https://github.com/acme/shop');

    const report = await backfillRepoIdentities(db, async () => {
      throw new Error('ECONNREFUSED');
    });

    expect(rowOf('p').githubRepoId).toBeNull();
    expect(rowOf('p').repoUrl).toBe('https://github.com/acme/shop');
    expect(report).toMatchObject({ asked: 1, learned: 0, healed: [] });
  });

  it('репозиторий не на github.com не спрашивается — сравнивать его не с чем', async () => {
    addProject(db, 'p', 'https://gitlab.com/acme/shop');
    let calls = 0;

    await backfillRepoIdentities(db, async () => {
      calls++;
      return { repoId: 1, fullName: 'acme/shop' };
    });

    expect(calls).toBe(0);
    expect(rowOf('p').githubRepoId).toBeNull();
  });
});
