/**
 * Общий кусок стаба `fd-run-build` для e2e-пайплайна: разбор КАДРА ОКРУЖЕНИЯ,
 * который панель кладёт на stdin (QA F-2, `encodeBuildEnvFrame` в
 * ../build-user.ts).
 *
 * Живёт отдельным файлом, потому что стабов три и они в двух разных e2e-файлах,
 * а расходящийся разбор кадра означал бы зелёные тесты на сломанном контракте —
 * ровно тот класс ошибки, который эти тесты и ловят.
 *
 * Что делает prelude: если первый аргумент `--env-stdin`, съедает его, читает
 * заголовок `FD-ENV-V1 <count>` и ровно count записей `NAME=VALUE`,
 * разделённых NUL, складывает их в массив `ENVP` и пишет одной строкой в
 * callLog:
 *
 *   fd-run-build-env <cwd> NAME=VALUE NAME=VALUE …
 *
 * После него `$1` — пользователь, `$2` — cwd, а хвост stdin — сам скрипт
 * сборки, ровно как в старом контракте. Настоящий хелпер разбирает кадр тем же
 * способом (`read -r -d ''`), поэтому расхождение форматов здесь всплывёт.
 */
export function envFrameStubPrelude(callLog: string): string {
  return (
    'ENVP=()\n' +
    'if [ "$1" = "--env-stdin" ]; then\n' +
    '  shift\n' +
    '  IFS= read -r FD_HDR\n' +
    '  FD_N="${FD_HDR#FD-ENV-V1 }"\n' +
    '  FD_I=0\n' +
    '  while [ "$FD_I" -lt "$FD_N" ]; do\n' +
    '    IFS= read -r -d "" FD_P || break\n' +
    '    ENVP+=("$FD_P")\n' +
    '    FD_I=$((FD_I + 1))\n' +
    '  done\n' +
    `  echo "fd-run-build-env $2 \${ENVP[*]}" >> ${JSON.stringify(callLog)}\n` +
    'fi\n'
  );
}
