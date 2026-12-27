import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import * as schema from '@fd/db';
import { servers, projects, services, domains, projectScreenshots } from '@fd/db';
import type { DbClient } from '@fd/db';
import { SCREENSHOT_FILE_EXT } from '@fd/shared';
import {
  captureProjectScreenshot,
  readProjectScreenshot,
  screenshotStatus,
  type ScreenshotDeps,
  type UnitRun,
} from '../screenshot-service';

const MIGRATIONS = resolve(import.meta.dirname, '../../../../packages/db/src/migrations');

function makeDb(): DbClient {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite, { schema }) as unknown as DbClient;
  migrate(db as never, { migrationsFolder: MIGRATIONS });
  return db;
}

function seed(db: DbClient, domain: string | null): void {
  db.insert(servers)
    .values({ id: 'local', name: 'panel', host: '127.0.0.1', isLocal: true, status: 'online' })
    .run();
  db.insert(projects)
    .values({
      id: 'p1',
      name: 'shop',
      serverId: 'local',
      repoUrl: 'https://github.com/acme/shop',
      branch: 'main',
      kind: 'static',
      baseDir: '/srv/frostdeploy/shop',
      serviceName: 'fd-shop',
      status: 'active',
    })
    .run();
  // Строка сервиса обязательна: публичный адрес есть у того, у кого есть
  // МАРШРУТ, а маршрут заводится по ней (`projectServesHttp`).
  db.insert(services)
    .values({
      id: 's1',
      projectId: 'p1',
      serverId: 'local',
      name: 'app',
      runtime: 'static',
      role: 'web',
      serviceName: 'fd-shop',
      status: 'active',
    })
    .run();
  if (domain) {
    db.insert(domains).values({ id: 'd1', projectId: 'p1', domain, isPrimary: true }).run();
  }
}

/* ───────────────────────── поддельный съёмщик ─────────────────────────
 *
 * Играет `scripts/fd-screenshot-run`: читает настоящее задание из `in/`,
 * ведёт себя как раннер и кладёт результат в `out/`. Смысл подделки не в том,
 * чтобы «протестировать съёмку без браузера», а в том, чтобы уметь ДОКАЗАТЬ
 * две вещи, которых настоящий браузер не показывает: что на путях отказа юнит
 * НЕ ЗАПУСКАЛСЯ, и что канарейка судит по СОКЕТУ — поэтому «сломанный»
 * съёмщик здесь по-настоящему стучится на слушатель панели.
 */
// Подпись WebP разорвана: RIFF, четыре байта длины, WEBP. Фикстура повторяет
// её буквально — сервис проверяет ОБА куска, и склеенный 'RIFFWEBP' прошёл бы
// мимо настоящего формата.
const WEBP = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.from([0x10, 0x00, 0x00, 0x00]),
  Buffer.from('WEBP', 'ascii'),
  Buffer.from('VP8 -BYTES'),
]);

interface FakeShooter {
  /** Что панель попросила запустить, по порядку. */
  started: string[];
  /** Разобранные задания: id → поля. */
  jobs: Record<string, Record<string, string>>;
  deps: ScreenshotDeps;
  root: string;
}

interface FakeBehaviour {
  /** Канарейка ДОСТУЧАЛАСЬ до петли — то есть периметр сломан. */
  guardBroken?: boolean;
  /** Юнит падает на этих режимах. */
  failOn?: ('canary' | 'capture')[];
  /** Что съёмщик оставит вместо нормального кадра. */
  frame?: Buffer | 'symlink' | 'none';
  /** Причина отказа в out/<id>.err. */
  errText?: string;
}

function fakeShooter(behaviour: FakeBehaviour = {}): FakeShooter {
  const root = mkdtempSync(join(tmpdir(), 'fd-shot-svc-'));
  mkdirSync(join(root, 'in'), { recursive: true });
  mkdirSync(join(root, 'out'), { recursive: true });

  const shooter: FakeShooter = {
    started: [],
    jobs: {},
    root,
    deps: {
      findBrowser: () => '/usr/bin/chromium',
      jobRoot: root,
      frameOwnerUid: () => process.getuid!(),
      startUnit: async (jobId: string): Promise<UnitRun> => {
        shooter.started.push(jobId);
        const raw = readFileSync(join(root, 'in', `${jobId}.job`), 'utf8');
        const job: Record<string, string> = {};
        for (const line of raw.split('\n')) {
          if (!line) continue;
          job[line.slice(0, line.indexOf('='))] = line.slice(line.indexOf('=') + 1);
        }
        shooter.jobs[jobId] = job;

        const mode = job.mode as 'capture' | 'canary';
        if (behaviour.failOn?.includes(mode)) {
          if (behaviour.errText) {
            writeFileSync(join(root, 'out', `${jobId}.err`), `${behaviour.errText}\n`, {
              mode: 0o640,
            });
          }
          return { ok: false, detail: 'Job failed. See journalctl -xe' };
        }

        if (mode === 'canary') {
          // Периметр сломан — браузер ДОХОДИТ до слушателя панели. Стучимся
          // по-настоящему: канарейка судит по сокету, и подделывать надо
          // именно сокет, а не флажок в памяти.
          if (behaviour.guardBroken) await fetch(job.url!).catch(() => {});
          return { ok: true, detail: '' };
        }

        const out = join(root, 'out', `${jobId}.${SCREENSHOT_FILE_EXT}`);
        if (behaviour.frame === 'none') return { ok: true, detail: '' };
        if (behaviour.frame === 'symlink') {
          // Ровно та подмена, ради которой панель обязана открывать кадр с
          // O_NOFOLLOW: вместо картинки — ссылка на секреты панели.
          const secret = join(root, 'pretend-dot-env');
          writeFileSync(secret, 'ENCRYPTION_KEY=supersecret\n', { mode: 0o600 });
          symlinkSync(secret, out);
          return { ok: true, detail: '' };
        }
        writeFileSync(out, behaviour.frame ?? WEBP, { mode: 0o640 });
        return { ok: true, detail: '' };
      },
    },
  };
  return shooter;
}

/** Готовый набор зависимостей «всё хорошо». */
function ok(behaviour: FakeBehaviour = {}): ScreenshotDeps & { shooter: FakeShooter } {
  const shooter = fakeShooter(behaviour);
  return { ...shooter.deps, resolveHost: async () => ['203.0.113.10'], shooter };
}

/** Съёмщик, которого звать НЕЛЬЗЯ: вызов будет провалом теста. */
function refuseToStart(started: string[]): ScreenshotDeps {
  const root = mkdtempSync(join(tmpdir(), 'fd-shot-never-'));
  mkdirSync(join(root, 'in'), { recursive: true });
  mkdirSync(join(root, 'out'), { recursive: true });
  return {
    findBrowser: () => '/usr/bin/chromium',
    jobRoot: root,
    frameOwnerUid: () => process.getuid!(),
    startUnit: async (jobId) => {
      started.push(jobId);
      throw new Error('юнит съёмщика не должен был запускаться');
    },
  };
}

describe('captureProjectScreenshot — отказы ДО съёмщика', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
  });

  it('домен, резолвящийся в 127.0.0.1, отвергнут ДО запуска юнита', async () => {
    seed(db, 'shop.example.com');
    const started: string[] = [];
    const result = await captureProjectScreenshot(db, 'p1', {
      ...refuseToStart(started),
      resolveHost: async () => ['127.0.0.1'],
    });

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.code).toBe('private-address');
    // Главное утверждение файла: браузер не поднимался вовсе — ни на съёмку,
    // ни на канарейку.
    expect(started).toHaveLength(0);
  });

  it('метаданные облака отвергнуты так же', async () => {
    seed(db, 'shop.example.com');
    const started: string[] = [];
    const result = await captureProjectScreenshot(db, 'p1', {
      ...refuseToStart(started),
      resolveHost: async () => ['169.254.169.254'],
    });
    expect(result.ok === false && result.code).toBe('private-address');
    expect(started).toHaveLength(0);
  });

  it('нет домена — нет ни резолвинга, ни съёмщика', async () => {
    seed(db, null);
    const started: string[] = [];
    let resolved = false;
    const result = await captureProjectScreenshot(db, 'p1', {
      ...refuseToStart(started),
      resolveHost: async () => {
        resolved = true;
        return ['203.0.113.10'];
      },
    });
    expect(result.ok === false && result.code).toBe('no-domain');
    expect(resolved).toBe(false);
    expect(started).toHaveLength(0);
  });

  it('нет браузера — штатный отказ, и в чужой DNS мы не ходим', async () => {
    seed(db, 'shop.example.com');
    let resolved = false;
    const result = await captureProjectScreenshot(db, 'p1', {
      findBrowser: () => null,
      resolveHost: async () => {
        resolved = true;
        return ['203.0.113.10'];
      },
    });
    expect(result.ok === false && result.code).toBe('no-browser');
    // Съёмка невозможна — значит и факт нашего интереса к домену наружу не
    // уходит.
    expect(resolved).toBe(false);
  });

  it('браузер есть, а съёмщик не развёрнут — отдельный отказ с инструкцией', async () => {
    seed(db, 'shop.example.com');
    const result = await captureProjectScreenshot(db, 'p1', {
      findBrowser: () => '/usr/bin/chromium',
      jobRoot: join(tmpdir(), 'fd-no-such-shooter-root'),
      resolveHost: async () => ['203.0.113.10'],
    });
    expect(result.ok === false && result.code).toBe('no-shooter');
    expect(result.ok === false && result.message).toContain('fd-screenshot-setup --install');
  });

  it('домен-редирект не выбирается: снимать 30x бессмысленно', async () => {
    seed(db, 'shop.example.com');
    db.insert(domains)
      .values({ id: 'd2', projectId: 'p1', domain: 'www.shop.example.com', isPrimary: false })
      .run();
    db.update(domains).set({ redirectTo: 'shop.example.com' }).where(eq(domains.id, 'd2')).run();

    const deps = ok();
    const seen: string[] = [];
    await captureProjectScreenshot(db, 'p1', {
      ...deps,
      resolveHost: async (host) => {
        seen.push(host);
        return ['203.0.113.10'];
      },
    });
    expect(seen).toEqual(['shop.example.com']);
    const capture = deps.shooter.jobs[deps.shooter.started[1]!]!;
    expect(capture.url).toBe('https://shop.example.com/');
  });
});

describe('captureProjectScreenshot — канарейка', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
    seed(db, 'shop.example.com');
  });

  it('канарейка запускается ПЕРВОЙ, до задания с чужим доменом', async () => {
    const deps = ok();
    await captureProjectScreenshot(db, 'p1', deps);

    expect(deps.shooter.started).toHaveLength(2);
    const [canaryId, captureId] = deps.shooter.started as [string, string];
    expect(deps.shooter.jobs[canaryId]!.mode).toBe('canary');
    expect(deps.shooter.jobs[captureId]!.mode).toBe('capture');
    // Идентификаторы связаны суффиксом: в журнале видно, что это одна съёмка.
    expect(canaryId).toBe(`${captureId}c`);
  });

  it('канарейка ходит на петлю ПО IP-ЛИТЕРАЛУ с ТЕМ ЖЕ пином', async () => {
    // Литерал, а не имя: имя не резолвится и без всяких правил, то есть
    // проверка именем прошла бы и на браузере вообще без флага.
    // Тот же пин — иначе канарейка не сказала бы ничего про настоящую съёмку.
    const deps = ok();
    await captureProjectScreenshot(db, 'p1', deps);
    const canary = deps.shooter.jobs[deps.shooter.started[0]!]!;
    expect(canary.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/fd-screenshot-canary$/);
    expect(canary.host).toBe('shop.example.com');
    expect(canary.ip).toBe('203.0.113.10');
  });

  it('ДОСТУЧАЛСЯ до петли — съёмки не будет вовсе', async () => {
    // Ровно тот случай, ради которого канарейка существует: флаг передан, а
    // замок не держит. Судим по сокету — поддельный съёмщик стучится
    // по-настоящему.
    const deps = ok({ guardBroken: true });
    const result = await captureProjectScreenshot(db, 'p1', deps);

    expect(result.ok === false && result.code).toBe('guard-broken');
    // Второго задания — с чужим доменом — не появилось.
    expect(deps.shooter.started).toHaveLength(1);
    expect(Object.values(deps.shooter.jobs).every((j) => j.mode === 'canary')).toBe(true);
  });

  it('канарейка не отработала — тоже отказ: недоказанный периметр не периметр', async () => {
    // Иначе «до петли не достучались» было бы зелёным на любом хосте, где
    // съёмщик сломан, и замок молча превратился бы в заглушку.
    const deps = ok({ failOn: ['canary'], errText: 'браузер не запустился: libnss3 отсутствует' });
    const result = await captureProjectScreenshot(db, 'p1', deps);

    expect(result.ok === false && result.code).toBe('guard-broken');
    // Причина от съёмщика доезжает до владельца, а не тонет в журнале.
    expect(result.ok === false && result.message).toContain('libnss3');
    expect(deps.shooter.started).toHaveLength(1);
  });

  it('задания убираются за собой — в in/ не копится мусор', async () => {
    const deps = ok();
    await captureProjectScreenshot(db, 'p1', deps);
    for (const id of deps.shooter.started) {
      expect(existsSync(join(deps.shooter.root, 'in', `${id}.job`))).toBe(false);
    }
  });
});

describe('captureProjectScreenshot — чтение кадра из чужого каталога', () => {
  let db: DbClient;
  beforeEach(() => {
    db = makeDb();
    seed(db, 'shop.example.com');
  });

  it('СИМЛИНК вместо кадра не читается — ENCRYPTION_KEY не станет «превью»', async () => {
    // Каталогом out/ владеет fd-screenshot, внутри которого крутится браузер с
    // чужим JavaScript. Наивное чтение положило бы содержимое /opt/frostdeploy/.env
    // в базу как картинку, а маршрут байтов отдал бы его по HTTP.
    const deps = ok({ frame: 'symlink' });
    const result = await captureProjectScreenshot(db, 'p1', deps);

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.message).toContain('символическая ссылка');
    expect(readProjectScreenshot(db, 'p1')).toBeUndefined();
  });

  it('не-WebP отбрасывается: под подписью image/webp не лежит что попало', async () => {
    const deps = ok({ frame: Buffer.from('ENCRYPTION_KEY=supersecret') });
    const result = await captureProjectScreenshot(db, 'p1', deps);
    expect(result.ok === false && result.message).toContain('не WebP');
    expect(readProjectScreenshot(db, 'p1')).toBeUndefined();
  });

  // Подпись WebP разорвана: RIFF в начале, длина, и только потом WEBP.
  // Проверять один префикс мало — под ним проходит ЛЮБОЙ RIFF-контейнер
  // (wav, avi). Найдено мутацией 07.09.2026: снятие второй половины проверки
  // не роняло ни одного теста, потому что фикстуры были только «валидный
  // WebP» и «вообще не картинка».
  it('RIFF, который не WEBP (wav), тоже отбрасывается', async () => {
    const wav = Buffer.concat([
      Buffer.from('RIFF', 'ascii'),
      Buffer.from([0x10, 0x00, 0x00, 0x00]),
      Buffer.from('WAVE', 'ascii'),
      Buffer.from('fmt '),
    ]);
    const result = await captureProjectScreenshot(db, 'p1', ok({ frame: wav }));
    expect(result.ok === false && result.message).toContain('не WebP');
    expect(readProjectScreenshot(db, 'p1')).toBeUndefined();
  });

  // Зеркало: слишком короткий файл не должен падать на subarray и обязан
  // считаться не-кадром (12 байт — минимум, где подпись вообще помещается).
  it('обрубок короче подписи отбрасывается, а не роняет чтение', async () => {
    const result = await captureProjectScreenshot(db, 'p1', ok({ frame: Buffer.from('RIFF') }));
    expect(result.ok === false && result.message).toContain('не WebP');
    expect(readProjectScreenshot(db, 'p1')).toBeUndefined();
  });

  it('кадра нет вовсе — отказ с причиной от съёмщика', async () => {
    const deps = ok({ frame: 'none', errText: 'браузер не отдал кадр (код 0)' });
    // `.err` пишется только на падении юнита, поэтому здесь его нет — но и
    // тогда отказ обязан быть внятным.
    const result = await captureProjectScreenshot(db, 'p1', deps);
    expect(result.ok === false && result.code).toBe('capture');
    expect(result.ok === false && result.message).toContain('не снялась');
  });

  it('юнит съёмки упал — причина из out/<id>.err доезжает до владельца', async () => {
    // systemctl отдаёт наружу только «Job failed, see journalctl»: без этого
    // файла владелец видел бы отказ без единого слова о том, почему.
    const deps = ok({ failOn: ['capture'], errText: 'браузер не отдал кадр (код 124)' });
    const result = await captureProjectScreenshot(db, 'p1', deps);
    expect(result.ok === false && result.message).toContain('код 124');
  });
});

describe('captureProjectScreenshot — запись результата', () => {
  let db: DbClient;

  beforeEach(() => {
    db = makeDb();
    seed(db, 'shop.example.com');
  });

  it('удачная съёмка кладёт кадр, размер вьюпорта и адрес', async () => {
    const result = await captureProjectScreenshot(db, 'p1', ok());
    expect(result.ok).toBe(true);
    expect(result.ok === true && result.status).toBe('stored');

    const row = readProjectScreenshot(db, 'p1');
    expect(row?.contentType).toBe('image/webp');
    expect(row?.sourceUrl).toBe('https://shop.example.com/');
    expect(row?.width).toBe(1280);
    expect(row?.height).toBe(800);
    expect(row?.byteSize).toBe(WEBP.byteLength);
    expect(row?.failedAt).toBeNull();
  });

  // Раньше этот тест утверждал ОБРАТНОЕ («строка не переписывается», дата
  // остаётся прежней) — и ровно этим держал дефект, найденный живым прогоном
  // 06.09.2026: планировщик считает просрочку по `capturedAt`, поэтому
  // неподвижная дата означала «сайт просрочен всегда». Статика, которую никто
  // не меняет, снималась каждый час навсегда: 82 запуска юнита за сутки на
  // стенде при семи реально обновившихся кадрах.
  it('те же байты — статус unchanged, кадр не переписан, но дата съёмки ДВИГАЕТСЯ', async () => {
    await captureProjectScreenshot(db, 'p1', ok());
    const first = readProjectScreenshot(db, 'p1')!;

    // Отматываем дату назад: без этого две съёмки подряд могут уложиться в одну
    // миллисекунду, и тест перестал бы отличать «дата подвинулась» от «дата
    // осталась» — то есть снова пустил бы дефект.
    const stale = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    db.update(projectScreenshots)
      .set({ capturedAt: stale })
      .where(eq(projectScreenshots.projectId, 'p1'))
      .run();

    const again = await captureProjectScreenshot(db, 'p1', ok());
    expect(again.ok === true && again.status).toBe('unchanged');

    const after = readProjectScreenshot(db, 'p1')!;
    expect(after.capturedAt > stale).toBe(true);
    // Сами байты и их ETag не трогали — иначе панель зря перекачивала бы кадр.
    expect(after.etag).toBe(first.etag);
    expect(Buffer.from(after.bytes).equals(Buffer.from(first.bytes))).toBe(true);
  });

  it('unchanged гасит прошлый провал', async () => {
    await captureProjectScreenshot(db, 'p1', ok());
    await captureProjectScreenshot(db, 'p1', ok({ failOn: ['capture'], errText: 'boom' }));
    expect(readProjectScreenshot(db, 'p1')!.failure).not.toBeNull();

    const again = await captureProjectScreenshot(db, 'p1', ok());
    expect(again.ok === true && again.status).toBe('unchanged');
    const after = readProjectScreenshot(db, 'p1')!;
    expect(after.failedAt).toBeNull();
    expect(after.failure).toBeNull();
  });

  it('ПРОВАЛ НЕ ЗАТИРАЕТ удачный кадр — только failed_at/failure', async () => {
    await captureProjectScreenshot(db, 'p1', ok());
    const before = readProjectScreenshot(db, 'p1')!;

    const failed = await captureProjectScreenshot(
      db,
      'p1',
      ok({ failOn: ['capture'], errText: 'net::ERR_CONNECTION_REFUSED' }),
    );
    expect(failed.ok).toBe(false);
    expect(failed.ok === false && failed.persisted).toBe(true);

    const after = readProjectScreenshot(db, 'p1')!;
    expect(Buffer.from(after.bytes).equals(Buffer.from(before.bytes))).toBe(true);
    expect(after.etag).toBe(before.etag);
    expect(after.capturedAt).toBe(before.capturedAt);
    expect(after.failedAt).not.toBeNull();
    expect(after.failure).toContain('ERR_CONNECTION_REFUSED');
  });

  it('следующая удачная съёмка гасит прошлый провал', async () => {
    await captureProjectScreenshot(db, 'p1', ok());
    await captureProjectScreenshot(db, 'p1', ok({ failOn: ['capture'], errText: 'boom' }));
    expect(readProjectScreenshot(db, 'p1')!.failedAt).not.toBeNull();

    const other = Buffer.concat([WEBP, Buffer.from('-OTHER')]);
    await captureProjectScreenshot(db, 'p1', ok({ frame: other }));
    const row = readProjectScreenshot(db, 'p1')!;
    expect(row.failedAt).toBeNull();
    expect(row.failure).toBeNull();
  });

  it('ПЕРВЫЙ в жизни проекта провал записать некуда — и сервис честно об этом говорит', async () => {
    // У схемы `bytes` NOT NULL: строки без кадра не существует. Отказ уезжает
    // вызывающему в ответе, а `persisted:false` — это не «забыли записать», а
    // измеримое свойство, на которое опирается UI.
    const failed = await captureProjectScreenshot(
      db,
      'p1',
      ok({ failOn: ['capture'], errText: 'boom' }),
    );
    expect(failed.ok === false && failed.persisted).toBe(false);
    expect(readProjectScreenshot(db, 'p1')).toBeUndefined();
    expect(db.select().from(projectScreenshots).all()).toHaveLength(0);
  });
});

describe('screenshotStatus — «снимать есть чем» это свойство ХОСТА', () => {
  it('supported=false, пока съёмщик не развёрнут целиком', () => {
    const db = makeDb();
    seed(db, 'shop.example.com');
    expect(
      screenshotStatus(db, 'p1', {
        findBrowser: () => '/usr/bin/chromium',
        jobRoot: join(tmpdir(), 'fd-no-such-shooter-root'),
      }).supported,
    ).toBe(false);
  });

  it('supported=true, когда есть и браузер, и каталоги обмена', () => {
    const db = makeDb();
    seed(db, 'shop.example.com');
    const shooter = fakeShooter();
    expect(screenshotStatus(db, 'p1', shooter.deps).supported).toBe(true);
  });
});

describe('captureProjectScreenshot — одиночный слот', () => {
  it('вторая параллельная съёмка получает busy, а не второй браузер', async () => {
    const db = makeDb();
    seed(db, 'shop.example.com');
    const deps = ok();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));

    const slow: ScreenshotDeps = {
      ...deps,
      resolveHost: async () => {
        await gate;
        return ['203.0.113.10'];
      },
    };

    const first = captureProjectScreenshot(db, 'p1', slow);
    const second = await captureProjectScreenshot(db, 'p1', slow);
    expect(second.ok === false && second.code).toBe('busy');

    release();
    expect((await first).ok).toBe(true);
    // Ровно одна съёмка на две попытки: канарейка + кадр, и ни одного лишнего
    // браузера. `MemoryMax=1G` в юните — на ИНСТАНС, а не на всех сразу.
    expect(deps.shooter.started).toHaveLength(2);
  });
});
