import { useEffect, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { Project, ProjectStatus } from '@fd/shared';
import { fetchProjects } from '@/api/projects';

/** Пока хоть один проект деплоится — список нужен часто. */
const POLL_DEPLOYING = 2_000;
/**
 * И в покое список нужен чаще, чем раз в 30 секунд, — иначе НАЧАЛО деплоя
 * можно не заметить вовсе.
 *
 * Первая версия этой правки брала здесь `POLLING_INTERVALS.projects` (30 с) и
 * тем самым чинила нагрузку ценой отзывчивости: деплой длиной 9.4 с проходил
 * между двумя опросами, и статус-точка в списке ни разу не показывала
 * «деплой». Замерено живьём 2026-09-06 — минута наблюдения за списком во
 * время настоящего деплоя не поймала ни одного изменения.
 *
 * Пять секунд — ровно та частота, что была у прежнего поштучного опроса,
 * поэтому отзывчивость возвращается К ПРЕЖНЕЙ, а не «примерно». Разница в
 * том, что это ОДИН запрос на весь список: 12 в минуту при любом числе
 * проектов вместо 12 × N.
 */
const POLL_IDLE = 5_000;

/**
 * Живой статус проекта для списков — из ОБЩЕГО запроса списка проектов.
 *
 * ─── Зачем так, а не «свой запрос на проект» (UI-F1) ────────────────────────
 *
 * Раньше хук делал `GET /api/projects/:id` НА КАЖДЫЙ проект раз в 5 секунд.
 * Боковая панель рисует все проекты установки, поэтому нагрузка росла линейно:
 * 12 запросов в минуту × N. У API панели свой лимитер — `createRateLimit(100,
 * 60_000)` в `server/src/index.ts`, — и арифметика сходится не в пользу
 * панели:
 *
 *   N × 12  +  2 (список)  +  2 (палитра)  +  6 (метрики)  >  100
 *
 *   N = 7 → 94  (влезает)          N = 8 → 106  (не влезает)
 *
 * То есть начиная с ВОСЬМОГО проекта панель пробивает собственный лимит,
 * просто будучи открытой — без единого клика, в одной вкладке. На стенде было
 * ровно восемь: поэтому дефект и стал видимым именно там. Консоль браузера
 * ровным потоком отдавала `429` на `/api/projects/:id`, и данные в интерфейсе
 * переставали обновляться (2026-09-06).
 *
 * Данные при этом дублировались: список `['projects']` боковая панель и так
 * опрашивает, и статус каждого проекта в нём уже есть. Теперь хук читает
 * оттуда, а частоту держит не на проекте, а на СПИСКЕ. Расход: 12 запросов в
 * минуту в покое и 30 во время деплоя — независимо от числа проектов. Против
 * прежних 12 × N это константа вместо прямой, а отзывчивость та же.
 *
 * Ключ запроса тот же `['projects']`, что у боковой панели, Обзора и палитры
 * команд, поэтому react-query держит ОДИН запрос на всех подписчиков; интервал
 * берётся наименьший из объявленных, и «часто, пока деплой» продолжает
 * работать.
 */
export function useDeployStatus(projectId: string) {
  const queryClient = useQueryClient();
  const prevStatusRef = useRef<ProjectStatus | undefined>(undefined);

  const { data: status } = useQuery({
    queryKey: ['projects'],
    queryFn: fetchProjects,
    select: (projects: Project[]) => projects.find((p) => p.id === projectId)?.status,
    refetchInterval: (query) =>
      (query.state.data as Project[] | undefined)?.some((p) => p.status === 'deploying')
        ? POLL_DEPLOYING
        : POLL_IDLE,
    enabled: !!projectId,
  });

  useEffect(() => {
    const prev = prevStatusRef.current;
    prevStatusRef.current = status;

    // Деплой только что закончился — доспрашиваем то, что списком не покрыто.
    if (prev === 'deploying' && status && status !== 'deploying') {
      queryClient.invalidateQueries({ queryKey: ['deployments', projectId] });
      queryClient.invalidateQueries({ queryKey: ['project', projectId] });
    }
  }, [status, projectId, queryClient]);

  return {
    status: status ?? ('created' as ProjectStatus),
    isDeploying: status === 'deploying',
  };
}
