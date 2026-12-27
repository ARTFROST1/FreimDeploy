import { describe, it, expect } from 'vitest';
import {
  classifyListenAddresses,
  databaseNamesFor,
  listenAddressesWarning,
  PROJECT_DB_SLUG_RE,
} from '../database.js';

describe('databaseNamesFor', () => {
  it('выводит одно и то же имя для роли и базы, дефис — в подчёркивание', () => {
    expect(databaseNamesFor('les-mubles')).toEqual({
      dbName: 'fdb_les_mubles',
      dbUser: 'fdb_les_mubles',
    });
  });

  it('слаг подчиняется тому же правилу, что имя проекта и SLUG_RE хелпера', () => {
    expect(PROJECT_DB_SLUG_RE.test('shop')).toBe(true);
    expect(PROJECT_DB_SLUG_RE.test('Shop')).toBe(false);
  });
});

/**
 * §3.19. Панель раздаёт проекту `DATABASE_URL` на `127.0.0.1` и на свежем
 * Debian это правда. На сервере, где PostgreSQL стоял ДО Freim Deploy, конфиг
 * чужой — и управляемая база может слушать весь мир, а владелец увидит только
 * loopback-строку подключения и слово «Готова».
 *
 * Три состояния, а не два: «не знаем» — это НЕ «безопасно». Сервер, который не
 * ответил на `SHOW listen_addresses`, не доказал ничего, но и пугать владельца
 * выдумкой нельзя — молчим.
 */
describe('classifyListenAddresses', () => {
  it.each(['localhost', '127.0.0.1', '::1', 'localhost, ::1', 'LOCALHOST'])(
    'считает %j петлевым',
    (value) => {
      expect(classifyListenAddresses(value)).toBe('loopback');
    },
  );

  it.each(['*', '0.0.0.0', '::', '0.0.0.0,::1', 'localhost,10.0.0.5', '10.0.0.5'])(
    'считает %j открытым наружу',
    (value) => {
      expect(classifyListenAddresses(value)).toBe('exposed');
    },
  );

  it.each([null, undefined, '', '   '])('не выдаёт вердикт по %j', (value) => {
    expect(classifyListenAddresses(value)).toBe('unknown');
  });

  /**
   * Одна открытая половина делает открытым весь ответ: `localhost,10.0.0.5`
   * значит, что кластер слушает и на 10.0.0.5 тоже.
   */
  it('достаточно ОДНОГО непетлевого адреса в списке', () => {
    expect(classifyListenAddresses('localhost,::1,192.168.1.10')).toBe('exposed');
  });
});

describe('listenAddressesWarning', () => {
  it('молчит про петлевой конфиг и про неизвестный', () => {
    expect(listenAddressesWarning('localhost')).toBeNull();
    expect(listenAddressesWarning(null)).toBeNull();
  });

  it('называет значение и не обещает, что панель его починит', () => {
    const text = listenAddressesWarning('*');
    expect(text).toContain('listen_addresses');
    expect(text).toContain('*');
    // Чужой конфиг панель не трогает — обещать обратное значит обещать
    // рестарт чужого кластера с чужими базами.
    expect(text).toMatch(/не менял|вручную|сами/i);
  });
});
