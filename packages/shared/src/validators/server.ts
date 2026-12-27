import { z } from 'zod/v3';
import { isRoutableDomain } from './platform-domain.js';

export const createServerSchema = z.object({
  name: z
    .string()
    .min(1, 'Server name is required')
    .max(64)
    .regex(/^[a-z0-9][a-z0-9-]*$/, 'Name must be lowercase alphanumeric with hyphens'),
  host: z
    .string()
    .min(1, 'Host is required')
    .max(255)
    .regex(/^[a-zA-Z0-9.:-]+$/, 'Invalid host'),
  sshPort: z.number().int().min(1).max(65535).default(22),
  sshUser: z
    .string()
    .max(64)
    .regex(/^[a-z_][a-z0-9_-]*$/, 'Invalid Unix username')
    .default('frostdeploy'),
  portRangeStart: z.number().int().min(1024).max(65535).default(4300),
  portRangeEnd: z.number().int().min(1024).max(65535).default(4999),
});

/**
 * Домен платформы ЭТОГО сервера (PLT-F22): из него выводится адрес его
 * проектов, `<проект>.<домен>`.
 *
 * Отличие от общей настройки (`platformDomainSchema`) одно, и оно
 * принципиальное: **голый IP тут не принимается**. Общая настройка допускает
 * IP, потому что на этапе установки домена ещё может не быть и панель обязана
 * как-то открываться. Здесь смысл ровно обратный: значение существует
 * исключительно ради выводимого адреса, а адрес вида `shop.157.228.135.39` не
 * маршрутизируется и сертификат на него не выпустят — то есть IP означал бы
 * «поле заполнено, а адреса всё равно нет».
 *
 * Пустая строка — законное значение: «своего домена нет, брать общую
 * настройку». Так поле и очищается.
 */
export const serverPlatformDomainSchema = z
  .string()
  .trim()
  .max(253)
  .refine(
    (v) => v === '' || isRoutableDomain(v),
    'Домен должен быть похож на example.com — латиница, точки и дефисы, без протокола, пути и пробелов. IP-адрес здесь не подходит: из него не выводится адрес сайта',
  );

export const updateServerSchema = createServerSchema.partial().extend({
  status: z.enum(['provisioning', 'online', 'unreachable', 'disabled']).optional(),
  platformDomain: serverPlatformDomainSchema.optional(),
  // 'guest' retired 2026-08-13: kept so existing guest rows still validate;
  // the PUT route rejects switching a server INTO guest.
  profile: z.enum(['owner', 'guest']).optional(),
});

export type CreateServerInput = z.infer<typeof createServerSchema>;
export type UpdateServerInput = z.infer<typeof updateServerSchema>;

export const confirmSshHostKeySchema = z.object({
  publicKey: z
    .string()
    .max(16_384)
    .regex(
      /^(ssh-ed25519|ecdsa-sha2-nistp(256|384|521)|rsa-sha2-(256|512)|ssh-rsa) [A-Za-z0-9+/]+={0,2}$/,
    ),
  fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/),
});

export type ConfirmSshHostKeyInput = z.infer<typeof confirmSshHostKeySchema>;
