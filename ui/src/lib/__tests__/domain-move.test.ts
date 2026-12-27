/**
 * Отчёт о смене домена платформы, переведённый в то, что видит владелец.
 *
 * Смена одного поля переселяет панель, портал и адрес каждого сайта, причём
 * половина последствий лежит вне базы панели — конфиг Caddy на каждом сервере и
 * копия `siteUrl` у клиентов портала. Раньше ответ был `{updated: true}`, тост
 * говорил «Домен обновлён», и о том, что панель осталась на прежнем адресе (или
 * что удалённому серверу конфиг не доехал), владелец узнавал сам.
 *
 * Логика живёт здесь, а не в platform-settings.tsx: фронт-тесты CI не могут
 * импортировать .tsx (react не установлен на этапе тестов) — см. docs/map/ui.md.
 */
import { describe, it, expect } from 'vitest';
import {
  summarizeDomainMove,
  summarizeGithubAppWebhook,
  type DomainMoveReport,
} from '../domain-move';

const clean: DomainMoveReport = {
  panelDomain: 'frostdeploy.creative-solution.ru',
  panelMoved: true,
  caddyFailed: [],
  caddySkipped: null,
  portal: { updated: 0, skipped: 0, failed: [], unavailable: null },
};

describe('summarizeDomainMove — адрес панели', () => {
  it('панель переехала — говорит куда идти дальше', () => {
    const summary = summarizeDomainMove(clean);

    expect(summary.tone).toBe('success');
    expect(summary.title).toContain('frostdeploy.creative-solution.ru');
    expect(summary.warnings).toEqual([]);
  });

  it('панель осталась на своём адресе — это сказано прямо, а не умолчано', () => {
    const summary = summarizeDomainMove({
      ...clean,
      panelMoved: false,
      panelDomain: 'panel.example.org',
    });

    expect(summary.title).toContain('panel.example.org');
    expect(summary.title).toMatch(/осталась|не переезжала/i);
  });

  it('адреса у панели нет вовсе — не выдумывает ссылку', () => {
    const summary = summarizeDomainMove({ ...clean, panelMoved: false, panelDomain: null });

    expect(summary.title).not.toContain('https://');
  });
});

describe('summarizeDomainMove — что осталось сделать руками', () => {
  it('сервер, которому конфиг не доехал, назван поимённо', () => {
    const summary = summarizeDomainMove({
      ...clean,
      caddyFailed: [{ serverId: 'remote-1', error: 'ssh: connection refused' }],
    });

    expect(summary.tone).toBe('warning');
    expect(summary.warnings.join(' ')).toContain('remote-1');
    expect(summary.warnings.join(' ')).toContain('ssh: connection refused');
  });

  it('отсутствие локального сервера объясняется, а не молчит', () => {
    const summary = summarizeDomainMove({ ...clean, caddySkipped: 'нет локального сервера' });

    expect(summary.tone).toBe('warning');
    expect(summary.warnings.join(' ')).toContain('нет локального сервера');
  });

  it('выключенный портал — предупреждение про адреса сайтов у клиентов', () => {
    const summary = summarizeDomainMove({
      ...clean,
      portal: { updated: 0, skipped: 0, failed: [], unavailable: 'CMS_UNAVAILABLE' },
    });

    expect(summary.tone).toBe('warning');
    expect(summary.warnings.join(' ')).toMatch(/портал/i);
  });

  /**
   * `CMS_NOT_ENABLED` — это не поломка, а «портала на этой установке нет
   * вообще». Ругаться на него значит показывать предупреждение каждому
   * владельцу, который CMS никогда не включал.
   */
  it('никогда не включавшийся портал предупреждением не считается', () => {
    const summary = summarizeDomainMove({
      ...clean,
      portal: { updated: 0, skipped: 0, failed: [], unavailable: 'CMS_NOT_ENABLED' },
    });

    expect(summary.tone).toBe('success');
    expect(summary.warnings).toEqual([]);
  });

  it('часть клиентов не переселилась — сказано сколько', () => {
    const summary = summarizeDomainMove({
      ...clean,
      portal: {
        updated: 2,
        skipped: 0,
        failed: [
          { id: 'c1', reason: 'HTTP 500' },
          { id: 'c2', reason: 'HTTP 500' },
        ],
        unavailable: null,
      },
    });

    expect(summary.tone).toBe('warning');
    expect(summary.warnings.join(' ')).toContain('2');
  });

  it('успешно переселённые клиенты попадают в заголовок, а не в предупреждения', () => {
    const summary = summarizeDomainMove({
      ...clean,
      portal: { updated: 3, skipped: 0, failed: [], unavailable: null },
    });

    expect(summary.tone).toBe('success');
    expect(summary.warnings).toEqual([]);
    expect(summary.title).toContain('3');
  });
});

/**
 * ROADMAP §8.0. Адрес вебхука GitHub App зашит в приложение при создании, а
 * домен панели потом меняется. Раньше панель лишь советовала поправить его
 * руками — и только при смене домена платформы; инцидент 203.31.40.195
 * случился на смене одного адреса панели, где совета не было вовсе. Теперь
 * панель переводит вебхук сама, а UI рассказывает, получилось ли.
 */
const OLD_HOOK = 'https://frostdeploy.freim.work/api/webhooks/github-app';
const NEW_HOOK = 'https://panel.freim.work/api/webhooks/github-app';

describe('summarizeGithubAppWebhook (§8.0)', () => {
  it('вебхук переведён — это строка в главном сообщении, не предупреждение', () => {
    const out = summarizeGithubAppWebhook({
      status: 'updated',
      from: OLD_HOOK,
      to: NEW_HOOK,
      mtlsBlocked: false,
    });
    expect(out.line).toContain(NEW_HOOK);
    // Честно про то, что API не умеет: callback/setup остались прежними.
    expect(out.line).toMatch(/callback/);
    expect(out.warnings).toEqual([]);
  });

  it('не вышло — предупреждение с точным адресом, который вписать руками', () => {
    const out = summarizeGithubAppWebhook({ status: 'failed', to: NEW_HOOK, error: 'таймаут' });
    expect(out.line).toBeNull();
    const text = out.warnings.join(' ');
    expect(text).toContain(NEW_HOOK);
    expect(text).toContain('таймаут');
    expect(text).toMatch(/Webhook URL/);
    // Секрет трогать нельзя — иначе перестанет сходиться подпись.
    expect(text).toMatch(/секрет не трогайте/);
  });

  it('ничего не поменялось — рассказывать нечего', () => {
    expect(
      summarizeGithubAppWebhook({ status: 'unchanged', url: NEW_HOOK, mtlsBlocked: false }),
    ).toEqual({ line: null, warnings: [] });
  });

  it('App нет или у панели нет домена — молчит', () => {
    expect(summarizeGithubAppWebhook({ status: 'not-configured' })).toEqual({
      line: null,
      warnings: [],
    });
    expect(summarizeGithubAppWebhook({ status: 'no-domain' })).toEqual({
      line: null,
      warnings: [],
    });
  });

  it('mTLS панели — предупреждает, что доставка не пройдёт, даже при верном адресе', () => {
    const out = summarizeGithubAppWebhook({
      status: 'unchanged',
      url: NEW_HOOK,
      mtlsBlocked: true,
    });
    expect(out.warnings.join(' ')).toMatch(/mTLS/);
  });
});

describe('summarizeDomainMove — вебхук GitHub App в отчёте о переезде (§8.0)', () => {
  it('переведён — отчёт остаётся успешным, строка про вебхук в заголовке', () => {
    const summary = summarizeDomainMove({
      ...clean,
      githubAppWebhook: { status: 'updated', from: OLD_HOOK, to: NEW_HOOK, mtlsBlocked: false },
    });
    expect(summary.tone).toBe('success');
    expect(summary.title).toContain(NEW_HOOK);
  });

  it('не вышло — отчёт становится предупреждением', () => {
    const summary = summarizeDomainMove({
      ...clean,
      githubAppWebhook: { status: 'failed', to: NEW_HOOK, error: 'GitHub ответил 401' },
    });
    expect(summary.tone).toBe('warning');
    expect(summary.warnings.join(' ')).toContain(NEW_HOOK);
  });

  it('поля в отчёте нет — молчит', () => {
    expect(summarizeDomainMove(clean).warnings).toEqual([]);
  });
});

/**
 * PLT-F26. Зона сервера переехала в базе и в конфиге Caddy, но wildcard у
 * регистратора панель завести не может. Промолчать — значит оставить владельца
 * с «домен сменился, а половина парка не открывается», причём без единой
 * ошибки на экране.
 */
describe('summarizeDomainMove — переехавшие зоны серверов', () => {
  it('называет новую запись целиком: имя и IP этого сервера', () => {
    const summary = summarizeDomainMove({
      ...clean,
      serverZones: [
        { serverName: 'stand-157', from: 's157.old.ru', to: 's157.new.ru', ip: '157.228.135.39' },
      ],
    });

    expect(summary.tone).toBe('warning');
    expect(summary.warnings[0]).toContain('*.s157.new.ru');
    expect(summary.warnings[0]).toContain('157.228.135.39');
    expect(summary.warnings[0]).toContain('stand-157');
  });

  it('без известного IP не выдумывает адрес', () => {
    const summary = summarizeDomainMove({
      ...clean,
      serverZones: [{ serverName: 'stand-157', from: 's157.old.ru', to: 's157.new.ru', ip: null }],
    });

    expect(summary.warnings[0]).toContain('IP этого сервера');
    expect(summary.warnings[0]).not.toContain('null');
  });

  it('переездов не было — предупреждать не о чем', () => {
    expect(summarizeDomainMove({ ...clean, serverZones: [] }).warnings).toEqual([]);
  });
});
