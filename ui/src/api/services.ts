import { api } from './client';
import type { Service, CreateServiceInput, UpdateServiceInput } from '@fd/shared';

/**
 * GET /:id/services — point rerefetch for a single project's services.
 * `ProjectDetail.services` (from `fetchProject`, see `api/projects.ts`) is the
 * primary source for the overview page; this is for callers that only need
 * services (e.g. after a create/update/delete) without refetching the whole
 * project.
 */
export function fetchServices(projectId: string) {
  return api.get<Service[]>(`/api/projects/${projectId}/services`);
}

export function createService(projectId: string, input: CreateServiceInput) {
  return api.post<Service>(`/api/projects/${projectId}/services`, input);
}

/** `name`/`runtime`/`role` are immutable after creation — not part of the patch shape. */
export function updateService(projectId: string, serviceId: string, patch: UpdateServiceInput) {
  return api.patch<Service>(`/api/projects/${projectId}/services/${serviceId}`, patch);
}

/**
 * PUT /:id/services/order — новый порядок сервисов (§9.6).
 *
 * Список ПОЛНЫЙ, по одному id на сервис: частичный означал бы, что номера
 * неназванных строк выбирает сервер, а от номеров зависит, кто держит
 * платформенный адрес (`reorderServicesSchema` в `@fd/shared`). Сервер
 * применяет конфиг Caddy сам — отдельного вызова не нужно.
 */
export function reorderServices(projectId: string, serviceIds: string[]) {
  return api.put<Service[]>(`/api/projects/${projectId}/services/order`, { serviceIds });
}

export function deleteService(projectId: string, serviceId: string) {
  return api.delete<{ deleted: boolean }>(`/api/projects/${projectId}/services/${serviceId}`);
}

/** Live `systemctl show` snapshot — service-detail Status tab's "Процесс" panel. */
export interface ServiceUnitDetail {
  activeState: string;
  subState: string;
  nRestarts: number;
  /** MemoryCurrent in bytes; null when unset or unavailable. */
  memoryBytes: number | null;
  /** Raw ActiveEnterTimestamp string; null when the unit was never active. */
  activeSince: string | null;
}

/** No unit to query: `static` services have no process, `guest` servers are never SSHed into for status. */
export type ServiceUnitStatus =
  | { unit: null; reason: 'static' | 'guest' }
  | { unit: ServiceUnitDetail };

/**
 * GET /:id/services/:serviceId/unit-status — polled by the Status tab's
 * "Процесс" panel. Static/guest come back as `{ unit: null, reason }` (not
 * an error); an executor/connection failure is a real error (502) that the
 * caller should treat as "статус недоступен" rather than fail the page.
 */
export function fetchServiceUnitStatus(projectId: string, serviceId: string) {
  return api.get<ServiceUnitStatus>(`/api/projects/${projectId}/services/${serviceId}/unit-status`);
}
