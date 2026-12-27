/**
 * Per-`code` hint text for the wizard's "Не удалось прочитать репозиторий"
 * panel (new-project.tsx, StepRepo's detectError block).
 *
 * Before Task 4, that panel always showed the same fixed line — "Проверь
 * ссылку и GitHub-токен в настройках платформы" — no matter what actually
 * went wrong. That's wrong for a timeout on a huge repo (nothing to do with
 * the token) and for a missing/private repo (which needs a different check
 * than "is the token valid"). The server now classifies the failure
 * (server/src/services/detector-service.ts's `classifyDetectError`) and the
 * api client already attaches the resulting `code` to the thrown Error (see
 * `messageFromError`/`error.code =` in ui/src/api/client.ts) — this maps
 * that code to the matching "what to do" hint.
 *
 * Kept as a pure function in ui/src/lib/ (not inline in the .tsx) because
 * frontend unit tests must never import a .tsx file — react isn't installed
 * at the CI test stage (see MEMORY: frostdeploy-ci-frontend-tests).
 *
 * Only the auth and rate_limit hints mention the GitHub token — every other
 * cause has nothing to do with it, and telling an owner to go check a token
 * that was never the problem just sends them on a dead-end detour. In
 * particular, not_found deliberately does NOT suggest a token: GitHub
 * returns the same 404 for "doesn't exist" and "private, no access" (see
 * git-service.ts's getBranches), so a token might fix it or might not —
 * the plan's constraint is "only auth (and rate_limit) mention the token",
 * and not_found isn't one of those two.
 */
export function detectErrorHint(code: string | undefined): string {
  switch (code) {
    case 'DETECT_AUTH':
      return 'Проверьте GitHub-токен в настройках платформы и права доступа к репозиторию.';
    case 'DETECT_RATE_LIMIT':
      return 'GitHub временно ограничил число запросов — подождите немного или добавьте GitHub-токен в настройках платформы: с токеном лимит выше.';
    case 'DETECT_NOT_FOUND':
      return 'Репозиторий или ветка не найдены — проверьте ссылку и название ветки.';
    case 'DETECT_TIMEOUT':
      // The brief's exact requirement: name the cause (too large to read in
      // the budget) and say continuing manually is safe, without touching
      // the token — a slow/huge repo has nothing to do with credentials.
      return 'Репозиторий оказался слишком большим, чтобы прочитать его за отведённое время. Можно продолжить и заполнить настройки сборки вручную — это безопасно.';
    case 'DETECT_INVALID_URL':
      return 'Проверьте ссылку на репозиторий — поддерживается формат https://github.com/owner/repo.';
    default:
      // Unknown/unclassified failure, or no code at all (network error,
      // older server). Deliberately generic and does NOT mention the token —
      // blaming credentials for an unrelated failure is the exact bug this
      // task fixes.
      return 'Можно продолжить и указать команды сборки и запуска вручную.';
  }
}
