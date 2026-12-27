import { describe, it, expect } from 'vitest';
import type { DetectResult, ServiceRole, ServiceRuntime } from '@fd/shared';
import {
  frameworkApplies,
  hasProcess,
  isStaticFramework,
  projectTypeBadge,
  projectTypeHint,
  projectTypeLabel,
  projectTypePayload,
  projectTypeRolePatch,
  projectTypeRuntimePatch,
  PROJECT_RUNTIME_OPTIONS,
  resolveProjectType,
  seedProjectType,
  servesWeb,
  workerToggleApplies,
} from '../project-type';

function makeDetected(over: Partial<DetectResult> = {}): DetectResult {
  const { sources: sourcesOver, ...rest } = over;
  return {
    framework: 'astro-static',
    runtime: 'static',
    role: 'web',
    buildCmd: 'npm run build',
    startCmd: null,
    outputDir: 'dist',
    rootDir: null,
    configWarning: null,
    nothingDetected: false,
    ...rest,
    sources: {
      framework: 'detected',
      runtime: 'detected',
      role: 'detected',
      buildCmd: 'detected',
      startCmd: 'detected',
      outputDir: 'detected',
      rootDir: null,
      ...sourcesOver,
    },
  };
}

const form = (over: {
  framework?: string | null;
  runtime?: ServiceRuntime | null;
  role?: ServiceRole | null;
}) => ({ framework: null, runtime: null, role: null, ...over });

describe('isStaticFramework', () => {
  it('a framework with no start command is static; an SSR one is not', () => {
    expect(isStaticFramework('astro-static')).toBe(true);
    expect(isStaticFramework('static')).toBe(true);
    expect(isStaticFramework('astro-ssr')).toBe(false);
    expect(isStaticFramework('nextjs')).toBe(false);
  });

  it('an unknown or absent framework is not static (defaults to node)', () => {
    expect(isStaticFramework(null)).toBe(false);
    expect(isStaticFramework('whatever')).toBe(false);
  });
});

describe('resolveProjectType', () => {
  it('uses the detected runtime/role when the form carries them', () => {
    expect(
      resolveProjectType(form({ framework: 'static', runtime: 'node', role: 'worker' })),
    ).toEqual({ runtime: 'node', role: 'worker' });
  });

  it('falls back to the framework when runtime is unknown (older server, or no detection yet)', () => {
    // Pre-F-13 behaviour, preserved verbatim: a static framework has no
    // process, anything else (including "nothing picked yet") does.
    expect(resolveProjectType(form({ framework: 'astro-static' }))).toEqual({
      runtime: 'static',
      role: 'web',
    });
    expect(resolveProjectType(form({ framework: 'nextjs' }))).toEqual({
      runtime: 'node',
      role: 'web',
    });
    expect(resolveProjectType(form({ framework: null }))).toEqual({ runtime: 'node', role: 'web' });
  });

  it('never yields a static worker — there is no process for it to be', () => {
    // createProjectSchema rejects runtime static + role worker outright; the
    // wizard must not be able to assemble that combination in the first place.
    expect(resolveProjectType(form({ runtime: 'static', role: 'worker' }))).toEqual({
      runtime: 'static',
      role: 'web',
    });
  });
});

describe('seedProjectType', () => {
  it('prefers the detect result when it actually decided the runtime', () => {
    const detected = makeDetected({
      runtime: 'node',
      role: 'worker',
      sources: { runtime: 'frostdeploy.json', role: 'frostdeploy.json' } as DetectResult['sources'],
    });
    expect(seedProjectType(detected, { runtime: 'static', role: 'web' })).toEqual({
      runtime: 'node',
      role: 'worker',
    });
  });

  it('falls back to the single scanned service when detection only guessed (B0: app in a subdirectory)', () => {
    const detected = makeDetected({
      framework: 'static',
      runtime: 'static',
      role: 'web',
      sources: { runtime: 'fallback', role: 'fallback' } as DetectResult['sources'],
    });
    expect(seedProjectType(detected, { runtime: 'python', role: 'worker' })).toEqual({
      runtime: 'python',
      role: 'worker',
    });
  });

  it('keeps the guessed static type when there is no scanned service either', () => {
    const detected = makeDetected({
      runtime: 'static',
      sources: { runtime: 'fallback', role: 'fallback' } as DetectResult['sources'],
    });
    expect(seedProjectType(detected, null)).toEqual({ runtime: 'static', role: 'web' });
  });

  it('returns null when there is nothing to seed from', () => {
    expect(seedProjectType(null, null)).toBeNull();
  });

  it('tolerates a legacy /detect response with no runtime at all', () => {
    // Finding I-2 (same reason detectionBadges optional-chains `sources`): the
    // panel ships as an archive and can outrun the server it talks to.
    const legacy = { framework: 'astro-static' } as unknown as DetectResult;
    expect(seedProjectType(legacy, null)).toBeNull();
    expect(seedProjectType(legacy, { runtime: 'node', role: 'worker' })).toEqual({
      runtime: 'node',
      role: 'worker',
    });
  });
});

describe('hasProcess / servesWeb / frameworkApplies', () => {
  it('a static site has no process but does serve the web', () => {
    const t = { runtime: 'static', role: 'web' } as const;
    expect(hasProcess(t)).toBe(false);
    expect(servesWeb(t)).toBe(true);
    expect(frameworkApplies(t)).toBe(true);
  });

  it('a node web service has both', () => {
    const t = { runtime: 'node', role: 'web' } as const;
    expect(hasProcess(t)).toBe(true);
    expect(servesWeb(t)).toBe(true);
    expect(frameworkApplies(t)).toBe(true);
  });

  it('a worker has a process but no address — nothing to offer a domain or a port to', () => {
    const t = { runtime: 'node', role: 'worker' } as const;
    expect(hasProcess(t)).toBe(true);
    expect(servesWeb(t)).toBe(false);
    expect(frameworkApplies(t)).toBe(false);
  });

  it('python has no framework in FRAMEWORKS — the picker must not claim otherwise', () => {
    expect(frameworkApplies({ runtime: 'python', role: 'web' })).toBe(false);
    expect(hasProcess({ runtime: 'python', role: 'web' })).toBe(true);
    expect(servesWeb({ runtime: 'python', role: 'web' })).toBe(true);
    expect(servesWeb({ runtime: 'python', role: 'worker' })).toBe(false);
  });
});

describe('projectTypeLabel / projectTypeHint', () => {
  it('never calls a worker a static site (the F-13 symptom)', () => {
    expect(projectTypeLabel({ runtime: 'node', role: 'worker' })).toBe('Фоновый процесс (Node)');
    expect(projectTypeLabel({ runtime: 'python', role: 'worker' })).toBe(
      'Фоновый процесс (Python)',
    );
    expect(projectTypeLabel({ runtime: 'static', role: 'web' })).toBe('Статический сайт');
    expect(projectTypeLabel({ runtime: 'node', role: 'web' })).toBe('Node-приложение');
    expect(projectTypeLabel({ runtime: 'python', role: 'web' })).toBe('Python-приложение');
  });

  it('the worker hint says out loud that there is no address', () => {
    expect(projectTypeHint({ runtime: 'node', role: 'worker' })).toContain('домен');
    expect(projectTypeHint({ runtime: 'static', role: 'web' })).not.toContain('домен');
  });
});

describe('projectTypeBadge', () => {
  it('badges a file-declared type as «из frostdeploy.json»', () => {
    const detected = makeDetected({
      runtime: 'node',
      role: 'worker',
      sources: { runtime: 'frostdeploy.json' } as DetectResult['sources'],
    });
    expect(projectTypeBadge(detected, form({ runtime: 'node', role: 'worker' }))).toBe('file');
  });

  it('badges a tree-detected type as auto, and never badges a guess', () => {
    const auto = makeDetected({
      runtime: 'python',
      role: 'worker',
      sources: { runtime: 'detected' } as DetectResult['sources'],
    });
    expect(projectTypeBadge(auto, form({ runtime: 'python', role: 'worker' }))).toBe('auto');

    const guess = makeDetected({
      runtime: 'static',
      sources: { runtime: 'fallback' } as DetectResult['sources'],
    });
    expect(projectTypeBadge(guess, form({ runtime: 'static', role: 'web' }))).toBeNull();
  });

  it('drops the badge once the owner has changed the type', () => {
    const detected = makeDetected({
      runtime: 'node',
      role: 'worker',
      sources: { runtime: 'frostdeploy.json' } as DetectResult['sources'],
    });
    expect(projectTypeBadge(detected, form({ runtime: 'node', role: 'web' }))).toBeNull();
    expect(projectTypeBadge(null, form({ runtime: 'node', role: 'worker' }))).toBeNull();
  });
});

describe('projectTypePayload', () => {
  it('sends nothing when nothing was detected and nothing was picked', () => {
    // Unchanged pre-F-13 behaviour: the server keeps its own defaults.
    expect(projectTypePayload(form({}))).toEqual({});
  });

  it('sends framework + derived kind when only a framework is known (legacy response / manual pick)', () => {
    expect(projectTypePayload(form({ framework: 'astro-static' }))).toEqual({
      framework: 'astro-static',
      kind: 'static',
    });
    expect(projectTypePayload(form({ framework: 'nextjs' }))).toEqual({
      framework: 'nextjs',
      kind: 'node',
    });
  });

  it('a worker sends runtime + role and NO framework/kind — the framework is a placeholder lie', () => {
    expect(
      projectTypePayload(form({ framework: 'static', runtime: 'node', role: 'worker' })),
    ).toEqual({ runtime: 'node', role: 'worker' });
  });

  it('python sends runtime + role and no framework', () => {
    expect(
      projectTypePayload(form({ framework: 'static', runtime: 'python', role: 'web' })),
    ).toEqual({ runtime: 'python', role: 'web' });
  });

  it('a node web project keeps sending framework + kind alongside runtime/role', () => {
    expect(
      projectTypePayload(form({ framework: 'astro-ssr', runtime: 'node', role: 'web' })),
    ).toEqual({ runtime: 'node', role: 'web', framework: 'astro-ssr', kind: 'node' });
  });

  it('a static project never sends role — the validator refuses runtime static + role worker', () => {
    expect(
      projectTypePayload(form({ framework: 'astro-static', runtime: 'static', role: 'worker' })),
    ).toEqual({ runtime: 'static', framework: 'astro-static', kind: 'static' });
  });
});

/* ---------------- ручная смена типа в мастере (ROADMAP §8.11а) ------------- */

describe('ручная смена типа', () => {
  const snap = (over: Partial<Parameters<typeof projectTypeRuntimePatch>[0]> = {}) => ({
    framework: null as string | null,
    runtime: null as ServiceRuntime | null,
    role: null as ServiceRole | null,
    ...over,
  });

  it('в селекте ровно три рантайма — те же, что знает createProjectSchema', () => {
    expect(PROJECT_RUNTIME_OPTIONS.map((o) => o.value)).toEqual(['static', 'node', 'python']);
  });

  it('у статики тумблера «фоновый процесс» нет — схема отвергает эту пару', () => {
    expect(workerToggleApplies('static')).toBe(false);
    expect(workerToggleApplies('node')).toBe(true);
    expect(workerToggleApplies('python')).toBe(true);
  });

  it('переключение на статику нормализует роль и стирает команду запуска', () => {
    // Иначе поле просто спрячется, а значение уедет в createProject.
    expect(
      projectTypeRuntimePatch(snap({ runtime: 'node', role: 'worker', framework: null }), 'static'),
    ).toEqual({ runtime: 'static', role: 'web', framework: null, startCmd: '' });
  });

  it('переключение на python сбрасывает фреймворк — для него он ничего не значит', () => {
    expect(
      projectTypeRuntimePatch(
        snap({ runtime: 'node', role: 'web', framework: 'nextjs' }),
        'python',
      ),
    ).toEqual({ runtime: 'python', role: 'web', framework: null });
  });

  it('переключение между node-вариантами фреймворк сохраняет', () => {
    expect(
      projectTypeRuntimePatch(
        snap({ runtime: 'static', role: 'web', framework: 'nextjs' }),
        'node',
      ),
    ).toEqual({ runtime: 'node', role: 'web', framework: 'nextjs' });
  });

  it('включение воркера снимает фреймворк: каждая запись FRAMEWORKS — web', () => {
    expect(projectTypeRolePatch(snap({ runtime: 'node', framework: 'nextjs' }), true)).toEqual({
      runtime: 'node',
      role: 'worker',
      framework: null,
    });
  });

  it('выключение воркера возвращает роль web', () => {
    expect(projectTypeRolePatch(snap({ runtime: 'python', role: 'worker' }), false)).toEqual({
      runtime: 'python',
      role: 'web',
      framework: null,
    });
  });

  it('рантайм ещё не известен — берётся тот, который и так показывает мастер', () => {
    // Репозиторий-воркер без единого маркера: /detect молчит, форма пуста, но
    // владелец обязан суметь сказать «это фоновый процесс» до создания.
    expect(projectTypeRolePatch(snap({}), true)).toEqual({
      runtime: 'node',
      role: 'worker',
      framework: null,
    });
  });

  it('ручной выбор доезжает до createProject', () => {
    const patched = projectTypeRuntimePatch(snap({ framework: 'astro-static' }), 'python');
    expect(projectTypePayload({ ...snap(), ...patched })).toEqual({
      runtime: 'python',
      role: 'web',
    });
  });
});
