import { describe, it, expect } from 'vitest';
import { createProjectSchema, updateProjectSchema, RESERVED_PROJECT_NAMES } from '../project';
import { isForbiddenRunUser, runUserSchema, PANEL_ACCOUNT } from '../paths';

describe('createProjectSchema', () => {
  it('should validate correct input', () => {
    const input = {
      repoUrl: 'https://github.com/user/repo',
      branch: 'main',
      name: 'my-project',
    };
    const result = createProjectSchema.safeParse(input);
    expect(result.success).toBe(true);
  });

  it('should reject invalid repo URL', () => {
    const input = {
      repoUrl: 'not-a-url',
      branch: 'main',
      name: 'my-project',
    };
    const result = createProjectSchema.safeParse(input);
    expect(result.success).toBe(false);
  });

  it('should reject missing required fields', () => {
    const result = createProjectSchema.safeParse({});
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.length).toBeGreaterThan(0);
    }
  });

  it('should reject invalid project name', () => {
    const input = {
      repoUrl: 'https://github.com/user/repo',
      name: 'Invalid Name!',
    };
    const result = createProjectSchema.safeParse(input);
    expect(result.success).toBe(false);
  });

  const withDeployTarget = (deployTarget: string) =>
    createProjectSchema.safeParse({
      repoUrl: 'https://github.com/user/repo',
      name: 'my-project',
      deployTarget,
    });

  it('accepts a valid guest docroot', () => {
    expect(withDeployTarget('/var/www/dikvi.ru/data/www').success).toBe(true);
  });
  it.each([
    'relative/path',
    '/var/www/../etc',
    '/var/www/$(reboot)',
    '/var/www/a b',
    '/var/www/a;b',
  ])('rejects unsafe docroot: %s', (p) => {
    expect(withDeployTarget(p).success).toBe(false);
  });

  const withLimits = (memMax: string, cpuQuota: string) =>
    createProjectSchema.safeParse({
      repoUrl: 'https://github.com/user/repo',
      name: 'my-project',
      memMax,
      cpuQuota,
    });

  it('accepts valid resource limits', () => {
    expect(withLimits('512M', '50%').success).toBe(true);
    expect(withLimits('2G', '200%').success).toBe(true);
    expect(withLimits('536870912', '100%').success).toBe(true);
  });
  it.each([
    ['512MB', '50%'],
    ['abc', '50%'],
    ['512M', '50'],
    ['512M', 'half'],
  ])('rejects invalid limits mem=%s cpu=%s', (m, c) => {
    expect(withLimits(m, c).success).toBe(false);
  });

  it('should accept optional fields', () => {
    const input = {
      repoUrl: 'https://github.com/user/repo',
      name: 'my-project',
      domain: 'example.com',
      envVars: [{ key: 'DB_URL', value: 'sqlite:memory', isSecret: true }],
    };
    const result = createProjectSchema.safeParse(input);
    expect(result.success).toBe(true);
  });
});

// Reserving system hostnames (doc/research/portal-domain-plan.md): a project
// named "cms" would silently steal the client-CMS portal's own
// cms.<platform_domain> route (server/src/services/caddy-service.ts).
describe('createProjectSchema — reserved system names', () => {
  const withName = (name: string) =>
    createProjectSchema.safeParse({
      repoUrl: 'https://github.com/user/repo',
      name,
    });

  it.each([...RESERVED_PROJECT_NAMES])('rejects reserved name "%s"', (name) => {
    const result = withName(name);
    expect(result.success).toBe(false);
    if (!result.success) {
      const message = result.error.issues.map((i) => i.message).join(' ');
      expect(message).toMatch(/зарезервировано/);
    }
  });

  it('rejects a reserved name regardless of case', () => {
    // The regex only allows lowercase, so an uppercase reserved name is caught
    // by the character-class rule first — this asserts it is STILL rejected,
    // not that the reserved-name message specifically fires.
    expect(withName('CMS').success).toBe(false);
  });

  it('still accepts an ordinary project name', () => {
    expect(withName('my-shop').success).toBe(true);
  });

  it('accepts a name that merely contains a reserved word', () => {
    expect(withName('my-cms-site').success).toBe(true);
  });
});

describe('createProjectSchema — systemd fields', () => {
  const baseProject = {
    repoUrl: 'https://github.com/user/repo',
    name: 'my-app',
  };

  it('accepts a valid extraPath', () => {
    const result = createProjectSchema.safeParse({
      ...baseProject,
      extraPath: '/home/deploy/.deno/bin',
    });
    expect(result.success).toBe(true);
  });

  it('rejects extraPath with spaces', () => {
    const result = createProjectSchema.safeParse({
      ...baseProject,
      extraPath: '/home/deploy/my path',
    });
    expect(result.success).toBe(false);
  });

  it('accepts a dedicated project username', () => {
    const result = createProjectSchema.safeParse({
      ...baseProject,
      runUser: 'fd-my-app',
    });
    expect(result.success).toBe(true);
  });

  it('rejects a valid but unrelated service username', () => {
    const result = createProjectSchema.safeParse({ ...baseProject, runUser: 'postgres' });
    expect(result.success).toBe(false);
  });

  it('rejects runUser starting with a number', () => {
    const result = createProjectSchema.safeParse({
      ...baseProject,
      runUser: '0deploy',
    });
    expect(result.success).toBe(false);
  });

  it('rejects runUser with spaces', () => {
    const result = createProjectSchema.safeParse({
      ...baseProject,
      runUser: 'my user',
    });
    expect(result.success).toBe(false);
  });

  /**
   * QA F-22: до починки сайты на одном хосте с панелью работали от её же
   * аккаунта и читали `/opt/frostdeploy/.env` — ключ, которым расшифровываются
   * SSH-ключи серверов, GitHub-токены и пароли баз. Теперь им заводится
   * `fd-<project>`, но обратный путь оставался открытым: достаточно было
   * прислать `runUser: "frostdeploy"`, и юнит снова поднимался под панелью.
   * Регистр и пробелы по краям не помогают — `isForbiddenRunUser` нормализует.
   */
  it('отвергает runUser = аккаунт панели, в любом регистре (F-22)', () => {
    for (const value of ['frostdeploy', 'FrostDeploy', '  frostdeploy  ']) {
      const result = createProjectSchema.safeParse({ ...baseProject, runUser: value });
      expect(result.success, `runUser=${JSON.stringify(value)} должен быть отвергнут`).toBe(false);
    }
  });

  /**
   * Страж границы: запрет на аккаунт панели живёт ТОЛЬКО в схеме (на входе
   * API), а `isForbiddenRunUser` его не знает — этот же предикат читает
   * `renderUnit`, где `frostdeploy` законная ДЕГРАДАЦИЯ: на хосте со старым
   * `harden-host.sh` per-site юзера завести нечем, и пайплайн поднимает юнит
   * под панелью с предупреждением, чтобы уже живой сайт продолжал деплоиться.
   * Слив эти два места в одно, деплой на таком хосте падает с «Refusing to
   * generate a unit» — так и случилось при интеграции волны 3.
   */
  it('запрет на аккаунт панели живёт в схеме, а не в общем списке (F-22)', () => {
    expect(isForbiddenRunUser(PANEL_ACCOUNT)).toBe(false);
    expect(runUserSchema.safeParse(PANEL_ACCOUNT).success).toBe(false);
    // root — наоборот: запрещён обоими, юнит от него не собирается никогда.
    expect(isForbiddenRunUser('root')).toBe(true);
    expect(runUserSchema.safeParse('root').success).toBe(false);
  });

  it('соседние привилегированные аккаунты по-прежнему запрещены', () => {
    for (const value of ['root', 'caddy', 'www-data']) {
      const result = createProjectSchema.safeParse({ ...baseProject, runUser: value });
      expect(result.success, `runUser=${JSON.stringify(value)} должен быть отвергнут`).toBe(false);
    }
  });

  it('accepts limitNofile in valid range', () => {
    const result = createProjectSchema.safeParse({
      ...baseProject,
      limitNofile: 65536,
    });
    expect(result.success).toBe(true);
  });

  it('rejects limitNofile below 1024', () => {
    const result = createProjectSchema.safeParse({
      ...baseProject,
      limitNofile: 512,
    });
    expect(result.success).toBe(false);
  });

  it('rejects limitNofile above 1048576', () => {
    const result = createProjectSchema.safeParse({
      ...baseProject,
      limitNofile: 2000000,
    });
    expect(result.success).toBe(false);
  });

  it('creates project without any systemd fields', () => {
    const result = createProjectSchema.safeParse(baseProject);
    expect(result.success).toBe(true);
  });

  it('accepts extraPath with colons for multiple dirs', () => {
    const result = createProjectSchema.safeParse({
      ...baseProject,
      extraPath: '/opt/bin:/home/deploy/.local/bin',
    });
    expect(result.success).toBe(true);
  });

  it('rejects a syntactically valid account outside the fd-* namespace', () => {
    const result = createProjectSchema.safeParse({
      ...baseProject,
      runUser: '_www',
    });
    expect(result.success).toBe(false);
  });

  it('accepts limitNofile at exactly 1024', () => {
    const result = createProjectSchema.safeParse({
      ...baseProject,
      limitNofile: 1024,
    });
    expect(result.success).toBe(true);
  });

  it('accepts limitNofile at exactly 1048576', () => {
    const result = createProjectSchema.safeParse({
      ...baseProject,
      limitNofile: 1048576,
    });
    expect(result.success).toBe(true);
  });
});

describe('createProjectSchema — runtime & role (Task 1.7)', () => {
  const baseProject = {
    repoUrl: 'https://github.com/user/repo',
    name: 'my-app',
  };

  it('accepts a python worker project', () => {
    const result = createProjectSchema.safeParse({
      ...baseProject,
      runtime: 'python',
      role: 'worker',
    });
    expect(result.success).toBe(true);
  });

  it('accepts a node web project', () => {
    const result = createProjectSchema.safeParse({
      ...baseProject,
      runtime: 'node',
      role: 'web',
    });
    expect(result.success).toBe(true);
  });

  it('accepts omitting both runtime and role', () => {
    const result = createProjectSchema.safeParse(baseProject);
    expect(result.success).toBe(true);
  });

  it('rejects an unknown runtime value', () => {
    const result = createProjectSchema.safeParse({
      ...baseProject,
      runtime: 'ruby',
    });
    expect(result.success).toBe(false);
  });

  it('rejects an unknown role value', () => {
    const result = createProjectSchema.safeParse({
      ...baseProject,
      role: 'admin',
    });
    expect(result.success).toBe(false);
  });

  it('rejects role=worker with runtime=static (a worker needs a process)', () => {
    const result = createProjectSchema.safeParse({
      ...baseProject,
      runtime: 'static',
      role: 'worker',
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      const message = result.error.issues.map((i) => i.message).join(' ');
      expect(message).toMatch(/worker/i);
    }
  });

  it('accepts role=worker with runtime=node', () => {
    const result = createProjectSchema.safeParse({
      ...baseProject,
      runtime: 'node',
      role: 'worker',
    });
    expect(result.success).toBe(true);
  });
});

describe('updateProjectSchema — runtime & role (Task 1.7)', () => {
  it('accepts updating runtime and role', () => {
    const result = updateProjectSchema.safeParse({
      runtime: 'python',
      role: 'worker',
    });
    expect(result.success).toBe(true);
  });

  it('rejects an unknown runtime value on update', () => {
    const result = updateProjectSchema.safeParse({ runtime: 'ruby' });
    expect(result.success).toBe(false);
  });
});

describe('updateProjectSchema — systemd fields', () => {
  it('accepts null values to clear fields', () => {
    const result = updateProjectSchema.safeParse({
      extraPath: null,
      runUser: null,
      limitNofile: null,
    });
    expect(result.success).toBe(true);
  });

  it('accepts valid systemd fields on update', () => {
    const result = updateProjectSchema.safeParse({
      extraPath: '/opt/bin',
      runUser: 'fd-my-app',
      limitNofile: 32768,
    });
    expect(result.success).toBe(true);
  });

  it('rejects invalid extraPath on update', () => {
    const result = updateProjectSchema.safeParse({
      extraPath: '/path with spaces',
    });
    expect(result.success).toBe(false);
  });

  it('rejects invalid runUser on update', () => {
    const result = updateProjectSchema.safeParse({
      runUser: 'Root User',
    });
    expect(result.success).toBe(false);
  });

  it('rejects out of range limitNofile on update', () => {
    const result = updateProjectSchema.safeParse({
      limitNofile: 100,
    });
    expect(result.success).toBe(false);
  });

  it('accepts empty update object', () => {
    const result = updateProjectSchema.safeParse({});
    expect(result.success).toBe(true);
  });

  it('rejects non-integer limitNofile', () => {
    const result = updateProjectSchema.safeParse({
      limitNofile: 1024.5,
    });
    expect(result.success).toBe(false);
  });
});

describe('updateProjectSchema — auto-deploy (task П1)', () => {
  it('accepts autoDeploy true with an explicit autoDeployBranch', () => {
    const result = updateProjectSchema.safeParse({
      autoDeploy: true,
      autoDeployBranch: 'release',
    });
    expect(result.success).toBe(true);
  });

  it('accepts autoDeployBranch: null to fall back to the project branch', () => {
    const result = updateProjectSchema.safeParse({ autoDeployBranch: null });
    expect(result.success).toBe(true);
  });

  it('rejects a non-boolean autoDeploy', () => {
    const result = updateProjectSchema.safeParse({ autoDeploy: 'yes' });
    expect(result.success).toBe(false);
  });

  it('rejects an empty-string autoDeployBranch', () => {
    const result = updateProjectSchema.safeParse({ autoDeployBranch: '' });
    expect(result.success).toBe(false);
  });
});

/**
 * DEP-F1, живой прогон 2026-09-03. Правило пути живёт в `validators/paths.ts` и
 * читается ДВУМЯ входами: файлом `frostdeploy.json` и API панели. Починка
 * только одного из них уже случалась — поэтому тест стоит именно на схеме
 * проекта, а не на файле конфига.
 */
describe('outputDir: корень репозитория', () => {
  it.each(['.', './', 'dist', './dist', 'build/client'])('принимает %s', (v) => {
    expect(updateProjectSchema.safeParse({ outputDir: v }).success).toBe(true);
  });

  it.each(['..', '../etc', 'a/../b', '.git', '.env', 'out dir', '/abs'])(
    'по-прежнему отвергает %s',
    (v) => {
      expect(updateProjectSchema.safeParse({ outputDir: v }).success).toBe(false);
    },
  );

  it('сообщение называет правило, а не список отсутствующих символов', () => {
    const r = updateProjectSchema.safeParse({ outputDir: '.git' });
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error.issues[0]?.message).toContain('use "." for the root');
  });
});

/**
 * §3.47/#12: имя проекта, начинающееся с `fd-`, даёт двойной префикс во всём,
 * что платформа именует сама (юнит `fd-fd-test`, unix-аккаунт, группа).
 * Чинится это ТОЛЬКО на входе — см. доккомент `PLATFORM_NAME_PREFIX`.
 */
describe('createProjectSchema — префикс fd- зарезервирован платформой', () => {
  const withName = (name: string) =>
    createProjectSchema.safeParse({ repoUrl: 'https://github.com/user/repo', name });

  it.each(['fd-test', 'fd-test-worker', 'fd-'])('отвергает имя "%s"', (name) => {
    const result = withName(name);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.map((i) => i.message).join(' ')).toMatch(/fd-/);
    }
  });

  it('не трогает имя, где fd- не в начале', () => {
    expect(withName('my-fd-site').success).toBe(true);
  });

  it('не трогает имя, начинающееся с fd без дефиса', () => {
    expect(withName('fdtest').success).toBe(true);
  });
});

/**
 * DEP-F7, живой прогон 2026-09-03: имя проекта — это ЕЩЁ И unix-аккаунт, и
 * два разных имени приводили к одному аккаунту. Оба способа проверены на
 * настоящей панели: панель создала два проекта с одинаковым `unix_user`.
 */
describe('createProjectSchema — из имени выводится unix-аккаунт (DEP-F7)', () => {
  const withName = (name: string) =>
    createProjectSchema.safeParse({ repoUrl: 'https://github.com/user/repo', name });

  const a29 = 'a'.repeat(29);

  it('29 символов — предел, который переживает деривацию целиком', () => {
    expect(withName(a29).success).toBe(true);
  });

  it('30-й символ уже обрезался бы — имя отвергается', () => {
    const r = withName(`${a29}b`);
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error.issues.map((i) => i.message).join(' ')).toMatch(/29/);
  });

  it('два длинных имени с общим началом больше не проходят оба', () => {
    // Ровно та пара, что на 157 получила один аккаунт fd-aaaa…
    expect(withName(`${a29}-first`).success).toBe(false);
    expect(withName(`${a29}-second`).success).toBe(false);
  });

  it('хвостовой дефис отвергнут: deriveUnixUser его срезает', () => {
    // `collide` и `collide-` давали один и тот же fd-collide.
    expect(withName('collide').success).toBe(true);
    expect(withName('collide-').success).toBe(false);
  });

  it('внутренние дефисы, включая двойные, по-прежнему разрешены', () => {
    expect(withName('a--b').success).toBe(true);
    expect(withName('my-cool-site-2').success).toBe(true);
    expect(withName('x').success).toBe(true);
  });
});

/**
 * §9.1: у обновления не было кросс-полевых правил вовсе — плоский `z.object`
 * записывал в строку проекта пару, которую создание отвергает.
 */
describe('updateProjectSchema — кросс-полевые правила (§9.1)', () => {
  it('отвергает runtime=static вместе с role=worker', () => {
    const r = updateProjectSchema.safeParse({ runtime: 'static', role: 'worker' });
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error.issues.map((i) => i.message).join(' ')).toMatch(/worker/i);
  });

  it('отвергает role=worker без runtime — схема не видит строку проекта', () => {
    const r = updateProjectSchema.safeParse({ role: 'worker' });
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error.issues.map((i) => i.message).join(' ')).toMatch(/runtime/i);
  });

  it('принимает role=worker вместе с node/python', () => {
    expect(updateProjectSchema.safeParse({ runtime: 'node', role: 'worker' }).success).toBe(true);
    expect(updateProjectSchema.safeParse({ runtime: 'python', role: 'worker' }).success).toBe(true);
  });

  it('принимает role=web без runtime', () => {
    expect(updateProjectSchema.safeParse({ role: 'web' }).success).toBe(true);
  });

  it('пустое тело по-прежнему валидно', () => {
    expect(updateProjectSchema.safeParse({}).success).toBe(true);
  });
});
