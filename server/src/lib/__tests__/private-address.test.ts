import { describe, it, expect } from 'vitest';
import { isPrivateAddress } from '../private-address';

/**
 * Guard против SSRF (спека фавиконок): панель ходит по адресу, который
 * задаёт содержимое ЧУЖОГО DNS. Домен клиента, указывающий на 127.0.0.1
 * или 169.254.169.254, превращает панель — хост с SSH-ключами ко всем
 * серверам — в инструмент против неё самой.
 */

describe('isPrivateAddress — IPv4', () => {
  it('пропускает публичные адреса', () => {
    expect(isPrivateAddress('8.8.8.8')).toBe(false);
    expect(isPrivateAddress('203.0.113.10')).toBe(false);
    expect(isPrivateAddress('148.253.209.181')).toBe(false);
  });

  it('режет loopback 127.0.0.0/8 целиком, а не только 127.0.0.1', () => {
    expect(isPrivateAddress('127.0.0.1')).toBe(true);
    expect(isPrivateAddress('127.1.2.3')).toBe(true);
    expect(isPrivateAddress('127.255.255.254')).toBe(true);
  });

  it('режет частные диапазоны RFC 1918', () => {
    expect(isPrivateAddress('10.0.0.1')).toBe(true);
    expect(isPrivateAddress('10.255.255.255')).toBe(true);
    expect(isPrivateAddress('192.168.0.1')).toBe(true);
    expect(isPrivateAddress('172.16.0.1')).toBe(true);
    expect(isPrivateAddress('172.31.255.255')).toBe(true);
  });

  it('не режет соседей 172.16/12 — 172.15 и 172.32 публичные', () => {
    expect(isPrivateAddress('172.15.255.255')).toBe(false);
    expect(isPrivateAddress('172.32.0.0')).toBe(false);
  });

  it('режет link-local 169.254/16 — это путь к метаданным облака', () => {
    expect(isPrivateAddress('169.254.169.254')).toBe(true);
    expect(isPrivateAddress('169.254.0.1')).toBe(true);
  });

  it('режет 0.0.0.0/8, CGNAT и broadcast', () => {
    expect(isPrivateAddress('0.0.0.0')).toBe(true);
    expect(isPrivateAddress('0.1.2.3')).toBe(true);
    expect(isPrivateAddress('100.64.0.1')).toBe(true);
    expect(isPrivateAddress('255.255.255.255')).toBe(true);
  });
});

describe('isPrivateAddress — IPv6', () => {
  it('режет loopback и unspecified', () => {
    expect(isPrivateAddress('::1')).toBe(true);
    expect(isPrivateAddress('::')).toBe(true);
  });

  it('режет unique-local fc00::/7 и link-local fe80::/10', () => {
    expect(isPrivateAddress('fc00::1')).toBe(true);
    expect(isPrivateAddress('fd12:3456::1')).toBe(true);
    expect(isPrivateAddress('fe80::1')).toBe(true);
    expect(isPrivateAddress('FE80::1')).toBe(true);
  });

  it('режет IPv4-mapped, иначе ::ffff:127.0.0.1 обходит проверку', () => {
    expect(isPrivateAddress('::ffff:127.0.0.1')).toBe(true);
    expect(isPrivateAddress('::ffff:10.0.0.1')).toBe(true);
    expect(isPrivateAddress('::ffff:8.8.8.8')).toBe(false);
  });

  it('пропускает публичные IPv6', () => {
    expect(isPrivateAddress('2001:4860:4860::8888')).toBe(false);
  });
});

describe('isPrivateAddress — мусор', () => {
  it('нераспознанное считает приватным: неизвестное не пускаем наружу', () => {
    expect(isPrivateAddress('')).toBe(true);
    expect(isPrivateAddress('not-an-ip')).toBe(true);
    expect(isPrivateAddress('999.999.999.999')).toBe(true);
  });
});
