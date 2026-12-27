/**
 * Чистая половина формы `/projects/:id/services/:name` → вкладка «Настройки»
 * (ROADMAP §3.24a, инвариант 10 карты docs/map/ui.md).
 *
 * Та же ловушка, что QA F-1 на настройках проекта, только сработать здесь ей
 * было ещё проще. Вкладка держит девять полей в локальном стейте и засевала их
 * эффектом `useEffect(..., [service])`, а `service` — это
 * `project.services.find(s => s.name === name)`, то есть НОВЫЙ объект на каждый
 * ответ ключа `['project', id]`. Ждать соседней мутации не требовалось: в
 * `ui/src/app.tsx` включён `refetchOnWindowFocus`, и достаточно было уйти на
 * другую вкладку браузера (за командой сборки, за именем домена) и вернуться —
 * набранное молча заменялось тем, что лежит в базе.
 *
 * Лечение — общее правило `shouldSeedForm`: засев один раз на СЕРВИС (по `id`,
 * а не по ссылке на объект). Плюс видимый признак несохранённого рядом с
 * кнопкой: раз форма больше не откатывается сама, владелец должен видеть, что
 * на экране намерение, а не то, что уже применено к юниту.
 */
import type { Service } from '@fd/shared';

/** Поля, которые вкладка держит в локальном стейте, — все строками. */
export interface ServiceFormFields {
  rootDir: string;
  buildCmd: string;
  startCmd: string;
  outputDir: string;
  healthcheckPath: string;
  domain: string;
  memMax: string;
  cpuQuota: string;
  limitNofile: string;
}

/** Ровно то, что форме нужно от `Service` (тест не собирает весь тип). */
export type ServiceFormSource = Pick<
  Service,
  | 'rootDir'
  | 'buildCmd'
  | 'startCmd'
  | 'outputDir'
  | 'healthcheckPath'
  | 'domain'
  | 'memMax'
  | 'cpuQuota'
  | 'limitNofile'
>;

/** Ответ API → значения контролируемых полей (`null` → `''`). */
export function serviceFormFields(service: ServiceFormSource): ServiceFormFields {
  return {
    rootDir: service.rootDir ?? '',
    buildCmd: service.buildCmd ?? '',
    startCmd: service.startCmd ?? '',
    outputDir: service.outputDir ?? '',
    healthcheckPath: service.healthcheckPath ?? '',
    domain: service.domain ?? '',
    memMax: service.memMax ?? '',
    cpuQuota: service.cpuQuota ?? '',
    limitNofile: service.limitNofile != null ? String(service.limitNofile) : '',
  };
}

/**
 * Две кнопки «Сохранить» на вкладке — своя у конфигурации сборки и своя у
 * лимитов, и каждая отправляет ТОЛЬКО свои поля. Значит и признак
 * несохранённого нужен свой у каждой: одна общая пометка загоралась бы над
 * карточкой, в которой ничего не трогали.
 */
export const SERVICE_CONFIG_FIELDS = [
  'rootDir',
  'buildCmd',
  'startCmd',
  'outputDir',
  'healthcheckPath',
  'domain',
] as const satisfies readonly (keyof ServiceFormFields)[];

export const SERVICE_LIMIT_FIELDS = [
  'memMax',
  'cpuQuota',
  'limitNofile',
] as const satisfies readonly (keyof ServiceFormFields)[];

/**
 * Есть ли несохранённое среди `fields`. Сравнивается ровно то, что уедет на
 * сервер: поля отправляются через `trim() || null`, поэтому лишние пробелы
 * «грязью» не считаются — иначе предупреждение зажигалось бы от случайного
 * пробела и перестало бы что-либо значить.
 */
export function isServiceFormDirty(
  service: ServiceFormSource | undefined | null,
  draft: ServiceFormFields,
  fields: readonly (keyof ServiceFormFields)[],
): boolean {
  if (!service) return false;
  const saved = serviceFormFields(service);
  return fields.some((key) => draft[key].trim() !== saved[key].trim());
}
