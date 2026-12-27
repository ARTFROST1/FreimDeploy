import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';
import { sshKeys } from './ssh-keys';
import { randomHex } from '../utils';

export const servers = sqliteTable(
  'servers',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => randomHex(8)),
    name: text('name').notNull().unique(),
    host: text('host').notNull(),
    sshPort: integer('ssh_port').notNull().default(22),
    sshUser: text('ssh_user').notNull().default('frostdeploy'),
    sshKeyId: text('ssh_key_id').references(() => sshKeys.id, {
      onDelete: 'set null',
    }),
    /** Owner-confirmed SSH host public key. Null means legacy/unverified. */
    sshHostPublicKey: text('ssh_host_public_key'),
    /** SHA256 fingerprint derived from sshHostPublicKey, shown to the owner. */
    sshHostFingerprint: text('ssh_host_fingerprint'),
    sshHostKeyVerifiedAt: text('ssh_host_key_verified_at'),
    /** Public IP used for DNS instructions and verification */
    publicIp: text('public_ip'),
    /**
     * Домен платформы ЭТОГО сервера — то, из чего выводится адрес его проектов
     * (`<проект>.<домен>`) и адрес их не-primary сервисов (PLT-F22).
     *
     * `null` — «своего нет»: адрес выводится из общей настройки
     * `settings.platform_domain`, как было до появления колонки. Поэтому
     * установка с одним сервером не замечает изменения вовсе.
     *
     * Зачем колонка вообще. Платформенный адрес — обещание «сайт доступен, даже
     * если владелец не привёл ни одного своего домена», и держится оно на
     * wildcard-записи, указывающей на КОНКРЕТНУЮ машину. Одна настройка на парк
     * это обещание нарушала: проект на втором сервере получал имя, которое DNS
     * уводит на первый.
     *
     * Требует своей wildcard A-записи на этот сервер — ровно как общая
     * настройка требует её для хоста панели.
     */
    platformDomain: text('platform_domain'),
    status: text('status', {
      enum: ['provisioning', 'online', 'unreachable', 'disabled'],
    })
      .notNull()
      .default('provisioning'),
    lastSeenAt: text('last_seen_at'),
    /**
     * Ownership profile (doc/V2-PLAN.md §13). `owner` = panel owns the box
     * (Caddy/systemd/ufw). `guest` = foreign infra (e.g. FASTPANEL); panel only
     * builds + places files and NEVER writes web-server/firewall config.
     * Guest mode retired 2026-08-13 — enum value kept for existing rows only.
     */
    profile: text('profile', { enum: ['owner', 'guest'] })
      .notNull()
      .default('owner'),
    /** Detected foreign control panel, if any (from the scanner) */
    detectedPanel: text('detected_panel'),
    /** Last read-only scan result as JSON (ServerScan) */
    lastScan: text('last_scan'),
    portRangeStart: integer('port_range_start').notNull().default(4300),
    portRangeEnd: integer('port_range_end').notNull().default(4999),
    /** 1 = control plane runs on this host; use LocalExecutor instead of SSH */
    isLocal: integer('is_local', { mode: 'boolean' }).notNull().default(false),
    createdAt: text('created_at')
      .notNull()
      .default(sql`(datetime('now'))`),
    updatedAt: text('updated_at')
      .notNull()
      .default(sql`(datetime('now'))`),
  },
  (table) => [index('idx_servers_status').on(table.status)],
);
