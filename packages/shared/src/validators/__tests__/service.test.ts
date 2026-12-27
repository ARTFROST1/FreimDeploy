import { describe, it, expect } from 'vitest';
import { createServiceSchema, serviceDomainSchema, serviceNameSchema } from '../service';

const base = { name: 'api', runtime: 'node' as const };

describe('createServiceSchema — команда запуска процессного сервиса (§9.1)', () => {
  it('принимает node-сервис с командой', () => {
    expect(createServiceSchema.safeParse({ ...base, startCmd: 'node index.js' }).success).toBe(
      true,
    );
  });

  // Строка сервиса законно живёт без своей команды, когда её объявляет
  // `services[].run.command` в frostdeploy.json — файл авторитетен.
  it('принимает node-сервис БЕЗ поля startCmd (команду даст файл)', () => {
    expect(createServiceSchema.safeParse(base).success).toBe(true);
  });

  it.each([null, '', '   '])('отвергает явно пустую команду (%p)', (startCmd) => {
    const r = createServiceSchema.safeParse({ ...base, startCmd });
    expect(r.success).toBe(false);
    if (!r.success)
      expect(r.error.issues.map((i) => i.message).join(' ')).toMatch(/start command/i);
  });

  it('отвергает пустую команду и у python', () => {
    expect(
      createServiceSchema.safeParse({ name: 'bot', runtime: 'python', startCmd: '' }).success,
    ).toBe(false);
  });

  it('у static пустая команда допустима — процесса нет', () => {
    expect(
      createServiceSchema.safeParse({ name: 'site', runtime: 'static', startCmd: null }).success,
    ).toBe(true);
  });
});

// §3.49: схема домена сервиса — единственное правило домена на продукт; до
// экспорта мастер валидировал домен через `isRoutableDomain` (то же правило,
// но без max(253)).
describe('serviceDomainSchema экспортируется из @fd/shared', () => {
  it('принимает обычный домен', () => {
    expect(serviceDomainSchema.safeParse('api.example.com').success).toBe(true);
  });

  it('отвергает голый IPv4 и домен без алфавитного TLD', () => {
    expect(serviceDomainSchema.safeParse('10.0.0.1').success).toBe(false);
    expect(serviceDomainSchema.safeParse('example.123').success).toBe(false);
  });

  it('отвергает имя длиннее 253 символов', () => {
    const long = `${'a'.repeat(250)}.com`;
    expect(serviceDomainSchema.safeParse(long).success).toBe(false);
  });
});

// §3.51: имя сервиса участвует в платформенном адресе
// `<сервис>.<проект>.<платформа>`, то есть обязано быть меткой DNS. `api-`
// схема пропускала, а `serviceAddress` (caddy-service.ts) молча не выдавал
// такому сервису адреса — отказ уехал на вход, где владельцу ещё можно назвать
// причину.
describe('serviceNameSchema — метка DNS (§3.51)', () => {
  it.each(['api', 'web1', 'a', 'my-api', 'a-b-c', '0'])('принимает %p', (name) => {
    expect(serviceNameSchema.safeParse(name).success).toBe(true);
  });

  it.each(['api-', 'a-', '-api', 'my-api-'])('отвергает %p', (name) => {
    expect(serviceNameSchema.safeParse(name).success).toBe(false);
  });

  it('отказ доезжает до createServiceSchema, а не только до самой схемы', () => {
    const r = createServiceSchema.safeParse({ name: 'api-', runtime: 'node' });
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error.issues.some((i) => i.path[0] === 'name')).toBe(true);
  });

  // Тот же вопрос, который решает `serviceAddress` в caddy-service.ts своим
  // `DNS_LABEL_RE`: разойдись эти два правила — сервис снова заводился бы без
  // адреса и без единого слова о том, почему.
  it('совпадает с DNS_LABEL_RE, которым serviceAddress отсекает имена', () => {
    const DNS_LABEL_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/i;
    for (const name of ['api', 'api-', 'a', 'a-b', '-a', 'ab-']) {
      expect(serviceNameSchema.safeParse(name).success, name).toBe(DNS_LABEL_RE.test(name));
    }
  });
});
