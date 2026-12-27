import { describe, it, expect } from 'vitest';
import { planDomainAttach } from '../domain-attach';
import { DEFAULT_REDIRECT_STATUS } from '@fd/shared';

describe('planDomainAttach — §3.4', () => {
  it('обслуживающий домен по-прежнему привязывается через PUT и не трогает редирект', () => {
    expect(planDomainAttach({ redirectTo: null, redirectStatus: DEFAULT_REDIRECT_STATUS })).toEqual(
      {
        attach: true,
        redirect: null,
      },
    );
  });

  it('redirect-only домен заводится ОДНИМ запросом, без привязки', () => {
    // Смысл §3.4: не включать обслуживание сайта на имени, которое заведено
    // только ради перенаправления, и не записывать его в `projects.domain`.
    expect(planDomainAttach({ redirectTo: 'shop.example.com', redirectStatus: 308 })).toEqual({
      attach: false,
      redirect: { redirectTo: 'shop.example.com', redirectStatus: 308 },
    });
  });

  it('пустая цель — это «отдаёт сайт», а не редирект в никуда', () => {
    // Select ещё не тронут: пустая строка не должна превратиться в PATCH с
    // пустым `redirectTo` — сервер отвергнет его, а владелец увидит ошибку
    // формата вместо привязки.
    expect(planDomainAttach({ redirectTo: '   ', redirectStatus: 307 })).toEqual({
      attach: true,
      redirect: null,
    });
  });
});
