import { describe, it, expect } from 'vitest';
import {
  suggestAdminDomain,
  suggestServerZone,
  rebaseServerZone,
  registrableDomain,
  wildcardRecordFor,
  platformAddresses,
  platformDomainSchema,
  isApexDomain,
  dnsRecordsFor,
} from '../platform-domain.js';

/**
 * Правило переехало сюда из server/src/services/caddy-service.ts, чтобы панель
 * могла показать в мастере настройки те же адреса, которые реально поднимет
 * Caddy (QA F-08, F-17). Если оно разъедется — мастер снова начнёт обещать одно,
 * а сервер делать другое.
 */
describe('suggestAdminDomain', () => {
  it('апекс отдаёт панели поддомен, оставляя сам апекс свободным под лендинг', () => {
    expect(suggestAdminDomain('obrazz-ai.ru')).toBe('frostdeploy.obrazz-ai.ru');
    expect(suggestAdminDomain('example.co.uk')).toBe('frostdeploy.example.co.uk');
  });

  it('домен, который уже поддомен, оставляет как есть — иначе выходит третий уровень', () => {
    expect(suggestAdminDomain('deploy.example.com')).toBe('deploy.example.com');
    expect(isApexDomain('deploy.example.com')).toBe(false);
  });

  it('на голом IP и пустом значении маршрутизировать нечего', () => {
    expect(suggestAdminDomain('203.0.113.10')).toBeNull();
    expect(suggestAdminDomain('')).toBeNull();
    expect(suggestAdminDomain(null)).toBeNull();
  });
});

describe('platformAddresses', () => {
  it('показывает все три адреса, которые получатся из базового домена', () => {
    expect(platformAddresses('obrazz-ai.ru')).toEqual({
      panel: 'frostdeploy.obrazz-ai.ru',
      portal: 'cms.obrazz-ai.ru',
      site: '<проект>.obrazz-ai.ru',
      apexFree: true,
    });
  });

  it('для поддомена сайты уходят на третий уровень — это и надо было показать заранее', () => {
    expect(platformAddresses('deploy.example.com')).toEqual({
      panel: 'deploy.example.com',
      portal: 'cms.deploy.example.com',
      site: '<проект>.deploy.example.com',
      apexFree: false,
    });
  });

  it('ничего не выводит из IP', () => {
    expect(platformAddresses('203.0.113.10')).toBeNull();
  });
});

describe('platformDomainSchema', () => {
  it('принимает домен и IPv4', () => {
    expect(platformDomainSchema.safeParse('obrazz-ai.ru').success).toBe(true);
    expect(platformDomainSchema.safeParse('203.0.113.10').success).toBe(true);
  });

  it('отвергает то, что дальше молча уехало бы в конфиг Caddy', () => {
    for (const bad of [
      'https://obrazz-ai.ru',
      'obrazz-ai.ru/panel',
      'образз.рф ',
      'localhost',
      '',
    ]) {
      expect(platformDomainSchema.safeParse(bad).success).toBe(false);
    }
  });
});

/**
 * Точные DNS-записи для экрана добавления домена (QA F-38).
 *
 * Раньше панель показывала поле и кнопку «добавить»: какая запись нужна, на
 * какой адрес и что делать с `www`, владелец должен был догадаться сам.
 */
describe('dnsRecordsFor', () => {
  it('для апекса — сама запись и отдельная строка под www', () => {
    expect(dnsRecordsFor('example.com', '203.0.113.10')).toEqual([
      {
        type: 'A',
        name: '@',
        host: 'example.com',
        value: '203.0.113.10',
        purpose: expect.any(String),
        optional: false,
      },
      {
        type: 'A',
        name: 'www',
        host: 'www.example.com',
        value: '203.0.113.10',
        purpose: expect.any(String),
        optional: true,
      },
    ]);
  });

  it('www помечен необязательным — без него апекс работает, просто www не отвечает', () => {
    const [, www] = dnsRecordsFor('example.com', '203.0.113.10');
    expect(www?.optional).toBe(true);
  });

  it('для поддомена — ровно одна запись, и в поле «Имя» метка, а не полное имя', () => {
    // Полное имя в этом поле у большинства регистраторов даёт
    // api.example.com.example.com.
    expect(dnsRecordsFor('api.example.com', '203.0.113.10')).toEqual([
      {
        type: 'A',
        name: 'api',
        host: 'api.example.com',
        value: '203.0.113.10',
        purpose: expect.any(String),
        optional: false,
      },
    ]);
  });

  it('многоуровневый поддомен отдаёт все метки ниже апекса', () => {
    expect(dnsRecordsFor('a.b.example.com', '203.0.113.10')[0]?.name).toBe('a.b');
  });

  it('составной публичный суффикс не путается с поддоменом', () => {
    expect(dnsRecordsFor('example.co.uk', '203.0.113.10')).toHaveLength(2);
    expect(dnsRecordsFor('shop.example.co.uk', '203.0.113.10')[0]?.name).toBe('shop');
  });

  it('www-хост сам по себе — поддомен, вторая строка ему не нужна', () => {
    const records = dnsRecordsFor('www.example.com', '203.0.113.10');
    expect(records).toHaveLength(1);
    expect(records[0]?.name).toBe('www');
  });

  it('пустое имя не даёт записей', () => {
    expect(dnsRecordsFor('  ', '203.0.113.10')).toEqual([]);
  });
});

/**
 * Зона добавляемого сервера (PLT-F22, схема парка от 2026-09-04): домен
 * покупается один, каждому серверу — своя зона уровнем глубже.
 *
 * Почему не «один wildcard на два IP», о чём просит интуиция: две A-записи на
 * одном wildcard дают round-robin, а не маршрутизацию. Замер на живом домене:
 * `glubzhe.eshe.sfotk-ai.ru` резолвится через `*.sfotk-ai.ru` — то есть
 * wildcard матчит НЕСКОЛЬКО меток, и забытая запись `*.s157.<домен>` не даёт
 * ошибки, а молча уводит на родительский сервер.
 */
describe('suggestServerZone', () => {
  it('предлагает поддомен по имени сервера', () => {
    expect(suggestServerZone('stand-157', 'sfotk-ai.ru')).toBe('stand-157.sfotk-ai.ru');
  });

  it('работает и когда домен платформы сам уже поддомен', () => {
    // Тогда зона сервера — четвёртый уровень. Для DNS это ничем не хуже.
    expect(suggestServerZone('s2', 'deploy.example.com')).toBe('s2.deploy.example.com');
  });

  it('приводит к нижнему регистру', () => {
    expect(suggestServerZone('Stand-157', 'SFOTK-AI.RU')).toBe('stand-157.sfotk-ai.ru');
  });

  it('срезает хвостовой дефис: меткой DNS он быть не может', () => {
    // `createServerSchema` такое имя пропускает (^[a-z0-9][a-z0-9-]*$), а
    // метка на дефис кончаться не может — сертификат на такое имя не выпустят.
    expect(suggestServerZone('stand-', 'sfotk-ai.ru')).toBe('stand.sfotk-ai.ru');
  });

  it('без домена платформы предлагать нечего', () => {
    expect(suggestServerZone('stand-157', null)).toBeNull();
    expect(suggestServerZone('stand-157', '')).toBeNull();
  });

  it('голый IP как домен платформы зоны не даёт', () => {
    expect(suggestServerZone('stand-157', '148.253.209.181')).toBeNull();
  });

  it('имя, не годное в метку DNS, не превращается в зону', () => {
    expect(suggestServerZone('-плохое', 'sfotk-ai.ru')).toBeNull();
    expect(suggestServerZone('', 'sfotk-ai.ru')).toBeNull();
  });
});

describe('rebaseServerZone', () => {
  it('переносит зону под старым доменом на новый', () => {
    expect(rebaseServerZone('s157.sfotk-ai.ru', 'sfotk-ai.ru', 'freim.work')).toBe(
      's157.freim.work',
    );
  });

  it('сохраняет всю глубину меток, а не только последнюю', () => {
    expect(rebaseServerZone('a.b.old.ru', 'old.ru', 'new.ru')).toBe('a.b.new.ru');
  });

  it('НЕ трогает зону на постороннем домене — её выбрал человек', () => {
    expect(rebaseServerZone('s157.freim.work', 'sfotk-ai.ru', 'creative-solution.ru')).toBeNull();
  });

  it('не считает переездом совпадение зоны с самим старым доменом', () => {
    // Зона РАВНА старому домену (сервер сидит на общей настройке явно) —
    // метки не остаётся, переносить нечего.
    expect(rebaseServerZone('sfotk-ai.ru', 'sfotk-ai.ru', 'freim.work')).toBeNull();
  });

  it('молчит, когда новый домен — голый IP', () => {
    expect(rebaseServerZone('s157.sfotk-ai.ru', 'sfotk-ai.ru', '157.228.135.39')).toBeNull();
  });

  it('молчит, когда зоны нет', () => {
    expect(rebaseServerZone(null, 'sfotk-ai.ru', 'freim.work')).toBeNull();
    expect(rebaseServerZone('', 'sfotk-ai.ru', 'freim.work')).toBeNull();
  });

  it('регистр не важен', () => {
    expect(rebaseServerZone('S157.SFOTK-AI.RU', 'sfotk-ai.ru', 'Freim.Work')).toBe(
      's157.freim.work',
    );
  });
});

describe('wildcardRecordFor', () => {
  it('для зоны-поддомена даёт метку со звёздочкой и апекс отдельно', () => {
    const r = wildcardRecordFor('s157.sfotk-ai.ru', '157.228.135.39');
    expect(r).toMatchObject({
      type: 'A',
      name: '*.s157',
      apex: 'sfotk-ai.ru',
      host: '*.s157.sfotk-ai.ru',
      value: '157.228.135.39',
    });
  });

  it('для апекса имя — голая звёздочка', () => {
    expect(wildcardRecordFor('example.com', '1.2.3.4')).toMatchObject({
      name: '*',
      apex: 'example.com',
    });
  });

  it('многосоставный TLD не разрезается пополам', () => {
    expect(wildcardRecordFor('s2.example.co.uk', '1.2.3.4')).toMatchObject({
      name: '*.s2',
      apex: 'example.co.uk',
    });
  });

  it('без IP и на голом IP рисовать нечего', () => {
    expect(wildcardRecordFor('s157.sfotk-ai.ru', '')).toBeNull();
    expect(wildcardRecordFor('157.228.135.39', '1.2.3.4')).toBeNull();
  });
});

/**
 * DOM-F6. Панель показывает под полем ввода записи для регистратора и
 * подписывает их «Это надо завести у регистратора X». В X попадало ИМЯ, которое
 * получится, а не ЗОНА, в которую записи идут: для `dom2.t.sfotk-ai.online`
 * подпись называла его самого, и владелец шёл искать у регистратора зону,
 * которой не существует. Апекса промах не касался — там имя и зона совпадают,
 * поэтому он и не был заметен.
 */
describe('registrableDomain', () => {
  it('поддомен любой глубины сводится к своей зоне', () => {
    expect(registrableDomain('dom2.t.sfotk-ai.online')).toBe('sfotk-ai.online');
    expect(registrableDomain('a.b.c.example.com')).toBe('example.com');
  });

  it('апекс — сам себе зона', () => {
    expect(registrableDomain('example.com')).toBe('example.com');
  });

  it('многосоставный TLD не разрезается пополам', () => {
    expect(registrableDomain('shop.example.co.uk')).toBe('example.co.uk');
    expect(registrableDomain('example.co.uk')).toBe('example.co.uk');
  });

  it('wildcard-префикс отбрасывается — зона от него не меняется', () => {
    expect(registrableDomain('*.s157.sfotk-ai.ru')).toBe('sfotk-ai.ru');
  });

  it('регистр не важен', () => {
    expect(registrableDomain('DOM2.T.SFOTK-AI.ONLINE')).toBe('sfotk-ai.online');
  });
});
