import { describe, it, expect } from 'vitest';
import {
  isGithubRepo,
  autoDeployTransport,
  summarizeAutoDeploy,
  repoCoverage,
} from '../auto-deploy';

const base = {
  autoDeploy: false,
  branch: 'main',
  repoUrl: 'https://github.com/acme/demo',
  hasWebhookSecret: false,
  appInstalled: false,
};

describe('isGithubRepo', () => {
  it('https и ssh-формы github.com', () => {
    expect(isGithubRepo('https://github.com/acme/demo')).toBe(true);
    expect(isGithubRepo('https://github.com/acme/demo.git')).toBe(true);
    expect(isGithubRepo('git@github.com:acme/demo.git')).toBe(true);
    expect(isGithubRepo('  HTTPS://GitHub.com/acme/demo  ')).toBe(true);
  });

  it('чужие хосты — не GitHub (App их не покрывает)', () => {
    expect(isGithubRepo('https://gitlab.com/acme/demo')).toBe(false);
    expect(isGithubRepo('https://git.example.org/acme/demo')).toBe(false);
    // Похожий, но чужой хост не должен пролезть по подстроке.
    expect(isGithubRepo('https://github.com.evil.tld/acme/demo')).toBe(false);
  });
});

describe('autoDeployTransport — чем доставляется пуш', () => {
  it('установленный App покрывает github-репозиторий: ни секрета, ни вебхука на репо', () => {
    expect(autoDeployTransport({ ...base, appInstalled: true })).toBe('app');
  });

  it('App установлен, но репозиторий не на github.com — доставляет секрет, не App', () => {
    expect(
      autoDeployTransport({
        ...base,
        appInstalled: true,
        hasWebhookSecret: true,
        repoUrl: 'https://gitlab.com/acme/demo',
      }),
    ).toBe('secret');
    expect(
      autoDeployTransport({
        ...base,
        appInstalled: true,
        repoUrl: 'https://gitlab.com/acme/demo',
      }),
    ).toBe('none');
  });

  it('без App доставляет ручной вебхук с секретом', () => {
    expect(autoDeployTransport({ ...base, hasWebhookSecret: true })).toBe('secret');
  });

  it('App впереди секрета: он не требует ничего настраивать', () => {
    expect(autoDeployTransport({ ...base, appInstalled: true, hasWebhookSecret: true })).toBe(
      'app',
    );
  });

  it('ни App, ни секрета — доставлять нечем', () => {
    expect(autoDeployTransport(base)).toBe('none');
  });
});

describe('summarizeAutoDeploy — описание СОХРАНЁННОГО состояния (QA F-1)', () => {
  it('выключенный автодеплой описан как выключенный', () => {
    const s = summarizeAutoDeploy(base);
    expect(s.enabled).toBe(false);
    expect(s.description).toContain('Выключен');
    expect(s.warn).toBe(false);
  });

  it('включённый называет ветку, за которой следит', () => {
    const s = summarizeAutoDeploy({ ...base, autoDeploy: true, appInstalled: true });
    expect(s.enabled).toBe(true);
    expect(s.description).toContain('main');
    expect(s.warn).toBe(false);
  });

  it('выключенный при установленном App подсказывает, что настраивать нечего', () => {
    const s = summarizeAutoDeploy({ ...base, appInstalled: true });
    expect(s.transport).toBe('app');
    expect(s.hint).toContain('GitHub App');
    expect(s.hint).toContain('секрет');
  });

  it('включённый через App не обещает секрета — его в этом пути нет', () => {
    const s = summarizeAutoDeploy({ ...base, autoDeploy: true, appInstalled: true });
    expect(s.hint).toContain('GitHub App');
  });

  it('включён, а доставлять пуш нечем — это единственный тревожный исход', () => {
    const s = summarizeAutoDeploy({ ...base, autoDeploy: true });
    expect(s.transport).toBe('none');
    expect(s.warn).toBe(true);
    expect(s.hint).toContain('вебхука');
  });

  it('выключен и доставлять нечем — просто подсказка, без тревоги', () => {
    const s = summarizeAutoDeploy(base);
    expect(s.warn).toBe(false);
    expect(s.hint).not.toBeNull();
  });

  it('пустая ветка проекта не превращает описание в дыру', () => {
    const s = summarizeAutoDeploy({ ...base, autoDeploy: true, branch: '', appInstalled: true });
    expect(s.description).toContain('отслеживаемую ветку');
  });
});

/* ------------------------------------------------------------------ *
 * ROADMAP §3.35 — покрытие КОНКРЕТНОГО репозитория
 * ------------------------------------------------------------------ */

describe('repoCoverage — три состояния, а не два', () => {
  it('covers:true — покрывает', () => {
    expect(repoCoverage({ covers: true })).toBe('covered');
  });

  it('covers:false — доказанно не покрывает', () => {
    expect(repoCoverage({ covers: false })).toBe('uncovered');
  });

  it('covers:null — «выяснить не удалось», и это НЕ «не покрывает»', () => {
    // Маршрут отвечает так, когда GitHub недоступен или ключ отозван. Слить
    // это с `false` значило бы соврать владельцу про автодеплой.
    expect(repoCoverage({ covers: null })).toBe('unknown');
  });

  it('ответа ещё нет (или маршрута нет у старого бэкенда) — тоже unknown', () => {
    expect(repoCoverage(undefined)).toBe('unknown');
    expect(repoCoverage(null)).toBe('unknown');
  });
});

describe('автодеплой знает про покрытие репозитория (§3.35)', () => {
  const withApp = { ...base, appInstalled: true };

  it('доказанное «не покрывает» выбивает App из доставки', () => {
    expect(autoDeployTransport({ ...withApp, coverage: 'uncovered' })).toBe('none');
    expect(autoDeployTransport({ ...withApp, coverage: 'uncovered', hasWebhookSecret: true })).toBe(
      'secret',
    );
  });

  it('«не выяснили» App из доставки НЕ выбивает — мы просто не знаем', () => {
    expect(autoDeployTransport({ ...withApp, coverage: 'unknown' })).toBe('app');
    expect(autoDeployTransport(withApp)).toBe('app');
  });

  it('покрывает — текст говорит про ЭТОТ репозиторий, а не про платформу', () => {
    const s = summarizeAutoDeploy({ ...withApp, autoDeploy: true, coverage: 'covered' });
    expect(s.hint).toContain('покрывает этот репозиторий');
    expect(s.warn).toBe(false);
  });

  it('не выяснили — текст об этом и говорит, ничего не обещая', () => {
    const s = summarizeAutoDeploy({ ...withApp, autoDeploy: true, coverage: 'unknown' });
    expect(s.hint).toContain('выяснить не удалось');
    expect(s.hint).not.toContain('покрывает этот репозиторий —');
    // Незнание — не повод красить карточку тревожным цветом.
    expect(s.warn).toBe(false);
  });

  it('включён, репозиторий вне установки и секрета нет — тревога с причиной', () => {
    const s = summarizeAutoDeploy({ ...withApp, autoDeploy: true, coverage: 'uncovered' });
    expect(s.transport).toBe('none');
    expect(s.warn).toBe(true);
    expect(s.hint).toContain('не входит в установку GitHub App');
  });

  it('репозиторий вне установки, но секрет есть — доставит секрет, и это сказано', () => {
    const s = summarizeAutoDeploy({
      ...withApp,
      autoDeploy: true,
      coverage: 'uncovered',
      hasWebhookSecret: true,
    });
    expect(s.transport).toBe('secret');
    expect(s.warn).toBe(false);
    expect(s.hint).toContain('в установку GitHub App не входит');
  });

  it('выключен и вне установки — подсказка называет, что чинить', () => {
    const s = summarizeAutoDeploy({ ...withApp, coverage: 'uncovered' });
    expect(s.warn).toBe(false);
    expect(s.hint).toContain('не входит в установку GitHub App');
  });

  it('без поля coverage поведение прежнее — панель может быть новее бэкенда', () => {
    const s = summarizeAutoDeploy({ ...withApp, autoDeploy: true });
    expect(s.transport).toBe('app');
    expect(s.hint).toContain('GitHub App');
  });
});
