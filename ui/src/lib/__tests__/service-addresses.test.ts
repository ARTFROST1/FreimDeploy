import { describe, it, expect } from 'vitest';
import { serviceAddressRows } from '../service-addresses';

const PLATFORM = 'shop.example.com';

describe('serviceAddressRows — §9.3', () => {
  it('primary не дублируется: его адрес и есть адрес проекта', () => {
    expect(
      serviceAddressRows({
        platform: PLATFORM,
        services: [{ name: 'web', address: PLATFORM, platformAddress: PLATFORM }],
      }),
    ).toEqual([]);
  });

  it('не-primary сервис без своего домена показывается на выводимом поддомене', () => {
    expect(
      serviceAddressRows({
        platform: PLATFORM,
        services: [
          { name: 'web', address: PLATFORM, platformAddress: PLATFORM },
          {
            name: 'api',
            address: 'api.shop.example.com',
            platformAddress: 'api.shop.example.com',
          },
        ],
      }),
    ).toEqual([{ service: 'api', address: 'api.shop.example.com', derived: true }]);
  });

  it('свой домен сервиса показывается как свой, а не как выданный платформой', () => {
    expect(
      serviceAddressRows({
        platform: PLATFORM,
        services: [
          {
            name: 'api',
            address: 'api.custom.ru',
            platformAddress: 'api.shop.example.com',
          },
        ],
      }),
    ).toEqual([{ service: 'api', address: 'api.custom.ru', derived: false }]);
  });

  it('сервис без единого адреса пропускается — строки «адреса нет» тут не нужно', () => {
    expect(
      serviceAddressRows({
        platform: null,
        services: [{ name: 'api', address: null, platformAddress: null }],
      }),
    ).toEqual([]);
  });

  it('primary опознаётся по имени, а не по позиции в списке', () => {
    // Порядок приходит с сервера (serviceResolveOrder); «первый = primary» —
    // это копия серверного правила во фронте, и она разъедется.
    expect(
      serviceAddressRows({
        platform: PLATFORM,
        services: [
          {
            name: 'api',
            address: 'api.shop.example.com',
            platformAddress: 'api.shop.example.com',
          },
          { name: 'web', address: PLATFORM, platformAddress: PLATFORM },
        ],
      }).map((r) => r.service),
    ).toEqual(['api']);
  });
});
