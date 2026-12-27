import { api } from './client';
import type { Server, Project, CreateServerInput, ServerScan, ServerProfile } from '@fd/shared';

export interface ServerWithCount extends Server {
  projectCount: number;
}

export interface ServerDetails extends Server {
  projects: Project[];
  publicKey: string | null;
}

export interface CreatedServer extends Server {
  publicKey: string;
  bootstrapCmd: string;
}

export interface ServerCheckResult {
  reachable: boolean;
  ready?: boolean;
  missing?: string[];
  facts?: Record<string, string>;
  publicIp?: string | null;
  error?: string;
}

export function fetchServers() {
  return api.get<ServerWithCount[]>('/api/servers');
}

export function fetchServer(id: string) {
  return api.get<ServerDetails>(`/api/servers/${id}`);
}

export function createServer(data: CreateServerInput) {
  return api.post<CreatedServer>('/api/servers', data);
}

export function checkServer(id: string) {
  return api.post<ServerCheckResult>(`/api/servers/${id}/check`);
}

export interface SshHostKeyCandidate {
  publicKey: string;
  fingerprint: string;
  algorithm: string;
}

export function scanServerHostKey(id: string) {
  return api.post<{ candidates: SshHostKeyCandidate[]; currentFingerprint: string | null }>(
    `/api/servers/${id}/host-key/scan`,
  );
}

export function confirmServerHostKey(id: string, candidate: SshHostKeyCandidate) {
  return api.post<Server>(`/api/servers/${id}/host-key/confirm`, {
    publicKey: candidate.publicKey,
    fingerprint: candidate.fingerprint,
  });
}

/**
 * Ручной перекат конфига Caddy (ROADMAP §8.0). Идемпотентно: то же самое
 * делает деплой, привязка домена и смена домена платформы — просто вызванное
 * отдельно, чтобы догнать сервер, которому apply не доехал, не меняя ради
 * этого что-нибудь другое.
 */
export interface CaddyApplyResponse {
  applied: boolean;
  sites?: number;
  reason?: string;
  message?: string;
}

export function applyServerCaddy(id: string) {
  return api.post<CaddyApplyResponse>(`/api/servers/${id}/caddy-apply`);
}

/** Read-only scan; may return an unreachable marker instead of a scan on SSH failure. */
export type ScanResponse = ServerScan | { reachable: false; error: string };

export function scanServer(id: string) {
  return api.post<ScanResponse>(`/api/servers/${id}/scan`);
}

// guest выведен из эксплуатации 2026-08-13 — сервер отклоняет переключение В guest.
export function updateServerProfile(id: string, profile: ServerProfile) {
  return api.put<Server>(`/api/servers/${id}`, { profile });
}

/**
 * Домен платформы сервера (PLT-F22). Пустая строка — «своего нет, брать общий».
 * Сервер после записи сам перерендеривает конфиг Caddy: адреса всех проектов
 * этого сервера меняются разом.
 */
export function updateServerPlatformDomain(id: string, platformDomain: string) {
  return api.put<Server>(`/api/servers/${id}`, { platformDomain });
}

/**
 * Резолвится ли зона сервера ИМЕННО на него. `wrong-ip` — самый частый случай:
 * запись `*.<зона>` не заведена, и отвечает wildcard уровнем выше.
 */
export interface ServerDomainCheck {
  zone: string | null;
  probe?: string;
  expectedIp: string | null;
  actualIp: string | null;
  ok: boolean;
  reason: 'ok' | 'wrong-ip' | 'no-record' | 'no-zone' | 'no-ip';
}

export function checkServerDomain(id: string) {
  return api.get<ServerDomainCheck>(`/api/servers/${id}/domain-check`);
}

export function deleteServer(id: string) {
  return api.delete<{ deleted: boolean }>(`/api/servers/${id}`);
}
