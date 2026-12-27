import { describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildJobFile,
  findBrowserExecutable,
  resolvePinnedAddress,
  shooterState,
  shooterUid,
  ScreenshotRefusal,
  SCREENSHOT_JOB_ID_RE,
} from '../screenshot-service';
import {
  SCREENSHOT_BROWSER_ENV,
  SCREENSHOT_VENDORED_BROWSER,
  SCREENSHOT_BROWSER_CANDIDATES,
} from '@fd/shared';

/**
 * Замки периметра съёмщика превью — панельная половина.
 *
 * Все они доказывают ОТКАЗ, а не удачу. «Скриншот example.com снялся» не стоит
 * почти ничего: он одинаково зелёный и с запертым браузером, и с настежь
 * открытым. Стоят проверки вида «домен, резолвящийся в 127.0.0.1, отвергнут ДО
 * того, как задание вообще написано на диск».
 *
 * Что браузер ДЕЙСТВИТЕЛЬНО заперт переданным пином — доказывает не этот файл,
 * а `screenshot-resolver.e2e.test.ts` живым браузером. Здесь проверяется, что
 * панель приняла правильное РЕШЕНИЕ и правильно его записала.
 */

describe('findBrowserExecutable — порядок и отказ', () => {
  it('переменная окружения побеждает системные пути', () => {
    const found = findBrowserExecutable(
      { [SCREENSHOT_BROWSER_ENV]: '/opt/my-chrome' },
      (p) => p === '/opt/my-chrome' || p === SCREENSHOT_VENDORED_BROWSER,
    );
    expect(found).toBe('/opt/my-chrome');
  });

  it('заданная переменная, указывающая в никуда, — это отказ, а не откат к списку', () => {
    // Иначе опечатка в FD_CHROME_PATH молча уводила бы съёмку на другой
    // браузер, и владелец чинил бы не то, что сломано.
    expect(
      findBrowserExecutable({ [SCREENSHOT_BROWSER_ENV]: '/opt/typo' }, (p) => p !== '/opt/typo'),
    ).toBeNull();
  });

  it('скачанный установщиком бинарник идёт раньше системных путей', () => {
    expect(findBrowserExecutable({}, () => true)).toBe(SCREENSHOT_VENDORED_BROWSER);
    expect(SCREENSHOT_BROWSER_CANDIDATES[0]).toBe(SCREENSHOT_VENDORED_BROWSER);
  });

  it('браузера нет нигде — null, и это штатное состояние', () => {
    expect(findBrowserExecutable({}, () => false)).toBeNull();
  });
});

describe('shooterState — «снимать есть чем» это ДВА условия', () => {
  const sandbox = () => mkdtempSync(join(tmpdir(), 'fd-shooter-'));

  it('браузер есть, съёмщик развёрнут — готовы', () => {
    const root = sandbox();
    mkdirSync(join(root, 'in'), { recursive: true });
    mkdirSync(join(root, 'out'), { recursive: true });
    expect(shooterState({ findBrowser: () => '/usr/bin/chromium', jobRoot: root })).toEqual({
      browser: true,
      dirs: true,
    });
  });

  it('браузер есть, а каталогов обмена нет — НЕ готовы', () => {
    // Системный chromium мог поставить админ руками, а `fd-screenshot-setup
    // --install` при этом не выполнялся: ни юзера, ни юнита, ни каталогов.
    // Кнопка съёмки в таком состоянии всегда падала бы — а кнопка, которая
    // всегда падает, хуже отсутствующей.
    const root = sandbox();
    expect(shooterState({ findBrowser: () => '/usr/bin/chromium', jobRoot: root })).toEqual({
      browser: true,
      dirs: false,
    });
  });

  it('каталоги есть, браузера нет — тоже НЕ готовы', () => {
    const root = sandbox();
    mkdirSync(join(root, 'in'), { recursive: true });
    mkdirSync(join(root, 'out'), { recursive: true });
    expect(shooterState({ findBrowser: () => null, jobRoot: root })).toEqual({
      browser: false,
      dirs: true,
    });
  });
});

describe('shooterUid — владелец кадра', () => {
  const passwd = (body: string) => {
    const f = join(mkdtempSync(join(tmpdir(), 'fd-passwd-')), 'passwd');
    writeFileSync(f, body);
    return f;
  };

  it('находит uid съёмщика по имени', () => {
    expect(
      shooterUid(
        passwd(
          'root:x:0:0::/root:/bin/bash\nfd-screenshot:x:997:997::/nonexistent:/usr/sbin/nologin\n',
        ),
      ),
    ).toBe(997);
  });

  it('нет такого юзера — null, и это НЕ «пропустим проверку»', () => {
    // `readShooterFile` на null отказывает: политика та же, что в
    // private-address.ts — запрещено, если не доказано обратное.
    expect(shooterUid(passwd('root:x:0:0::/root:/bin/bash\n'))).toBeNull();
  });

  it('нечитаемый /etc/passwd — null, а не исключение', () => {
    expect(shooterUid('/no/such/passwd')).toBeNull();
  });

  it('не путает съёмщика с юзером, чьё имя начинается так же', () => {
    expect(shooterUid(passwd('fd-screenshotter:x:1001:1001::/x:/bin/sh\n'))).toBeNull();
  });
});

describe('buildJobFile — контракт с bash-раннером', () => {
  it('собирает ровно четыре строки в известном порядке', () => {
    expect(
      buildJobFile({
        mode: 'capture',
        url: 'https://shop.example.com/',
        host: 'shop.example.com',
        ip: '203.0.113.10',
      }),
    ).toBe('mode=capture\nurl=https://shop.example.com/\nhost=shop.example.com\nip=203.0.113.10\n');
  });

  it('канареечное задание отличается ровно режимом и адресом', () => {
    expect(
      buildJobFile({
        mode: 'canary',
        url: 'http://127.0.0.1:45123/fd-screenshot-canary',
        host: 'shop.example.com',
        ip: '203.0.113.10',
      }),
    ).toBe(
      'mode=canary\nurl=http://127.0.0.1:45123/fd-screenshot-canary\n' +
        'host=shop.example.com\nip=203.0.113.10\n',
    );
  });

  it('перевод строки в поле — отказ: он разрезал бы строку задания на две', () => {
    // Разрезанная строка — это дописанный ключ мимо проверки первого.
    expect(() =>
      buildJobFile({
        mode: 'capture',
        url: 'https://shop.example.com/',
        host: 'shop.example.com\nip=127.0.0.1',
        ip: '203.0.113.10',
      }),
    ).toThrow(ScreenshotRefusal);
  });
});

describe('SCREENSHOT_JOB_ID_RE — идентификатор становится путём и именем юнита', () => {
  it.each(['a', 'deadbeefdeadbeef', 'deadbeefdeadbeefc', 'A1_b-2'])('пускает %j', (id) => {
    expect(SCREENSHOT_JOB_ID_RE.test(id)).toBe(true);
  });

  it.each([
    ['', 'пусто'],
    ['../../etc/passwd', 'обход каталога'],
    ['a/b', 'слэш'],
    ['a.png', 'точка открывает ..'],
    ['-lead', 'дефис первым — это флаг для командной строки'],
    ['a b', 'пробел'],
    ['a'.repeat(65), 'длиннее 64'],
  ])('отвергает %j (%s)', (id) => {
    expect(SCREENSHOT_JOB_ID_RE.test(id)).toBe(false);
  });
});

describe('resolvePinnedAddress — отказ до всякого браузера', () => {
  const refuse = async (addresses: string[]): Promise<ScreenshotRefusal> => {
    try {
      await resolvePinnedAddress('shop.example.com', async () => addresses);
    } catch (err) {
      return err as ScreenshotRefusal;
    }
    throw new Error('ожидался отказ, а его не было');
  };

  it('петля отвергнута', async () => {
    expect((await refuse(['127.0.0.1'])).code).toBe('private-address');
    expect((await refuse(['127.53.1.9'])).code).toBe('private-address');
  });

  it('метаданные облака отвергнуты', async () => {
    expect((await refuse(['169.254.169.254'])).code).toBe('private-address');
  });

  it('RFC 1918 и CGNAT отвергнуты', async () => {
    expect((await refuse(['10.0.0.5'])).code).toBe('private-address');
    expect((await refuse(['192.168.1.1'])).code).toBe('private-address');
    expect((await refuse(['100.64.0.1'])).code).toBe('private-address');
  });

  it('IPv6-петля и IPv4-mapped отвергнуты', async () => {
    expect((await refuse(['::1'])).code).toBe('private-address');
    expect((await refuse(['::ffff:127.0.0.1'])).code).toBe('private-address');
    expect((await refuse(['fd00::1'])).code).toBe('private-address');
  });

  it('ОДИН приватный адрес среди публичных отвергает домен целиком', async () => {
    // Домен, у которого хоть один A-record смотрит внутрь, приготовлен для
    // нас; выбирать из его адресов «хороший» — это играть в лотерею, которую
    // разыгрывает тот, кто владеет зоной.
    expect((await refuse(['203.0.113.10', '127.0.0.1'])).code).toBe('private-address');
  });

  it('пустой ответ DNS — отказ', async () => {
    expect((await refuse([])).code).toBe('dns');
  });

  it('падение резолвера — отказ, а не необработанное исключение', async () => {
    try {
      await resolvePinnedAddress('shop.example.com', async () => {
        throw new Error('ENOTFOUND');
      });
      throw new Error('ожидался отказ');
    } catch (err) {
      expect((err as ScreenshotRefusal).code).toBe('dns');
    }
  });

  it('публичный адрес проходит и возвращается для пиннинга', async () => {
    await expect(
      resolvePinnedAddress('shop.example.com', async () => ['203.0.113.10']),
    ).resolves.toBe('203.0.113.10');
  });
});
