/**
 * "Итоговое окружение" (final environment) preview — the merged view of what
 * a service actually deploys with, per variable source. Produced by
 * `server/src/services/env-preview.ts`'s `mergeEnvPreview`, served by
 * `GET /:id/env/preview`, and consumed by the panel to explain the
 * project-vs-service inheritance model instead of leaving it implicit.
 */
export type EnvPreviewSource = 'project' | 'service' | 'frostdeploy.json' | 'platform';

export interface EnvPreviewVar {
  key: string;
  /**
   * Already masked (`••••••••`) for secrets — see `getProjectEnvVars`; never a
   * decrypted secret value. Пустая строка у платформенной переменной, значение
   * которой ещё не существует, — см. {@link EnvPreviewVar.pending}.
   */
  value: string;
  isSecret: boolean;
  source: EnvPreviewSource;
  buildExposed: boolean;
  /** True when this key also exists among the shared (project-level) vars and this row won by being the service's own. */
  overridesShared: boolean;
  /**
   * Значения ещё нет, но переменная будет (§9.5).
   *
   * Единственный случай — `FD_SVC_<ИМЯ>_PORT` соседа, которому платформа ещё
   * не выделила порт: порт выдаётся первым деплоем. Показать такую строку без
   * значения честнее обоих других вариантов: не показать вовсе — соврать, что
   * переменной не будет; подставить что-нибудь — соврать про её значение.
   */
  pending: boolean;
}
