#!/usr/bin/env bash
#
# Одна команда для релиза из терминала: тегирует текущий main и пушит тег —
# дальше GitHub Actions (release.yml) сам собирает и публикует.
#
#   pnpm release              # следующий rc автоматически (rc.N → rc.N+1)
#                             на финальном теге откажется и попросит указать явно
#   pnpm release 0.2.0-rc.18  # явная версия
#
# Кто не хочет терминал — есть кнопка: Actions → release → Run workflow.
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"

branch=$(git branch --show-current)
if [ "$branch" != "main" ]; then
  echo "❌ Релиз режется только с main (сейчас: '$branch'). Сначала: git checkout main" >&2
  exit 1
fi

if [ -n "$(git status --porcelain)" ]; then
  echo "❌ Есть незакоммиченные изменения — закоммить или спрячь их, потом релизь." >&2
  exit 1
fi

echo "→ Синхронизируюсь с origin…"
git fetch origin main --tags --quiet
if [ "$(git rev-parse HEAD)" != "$(git rev-parse origin/main)" ]; then
  echo "❌ Локальный main ≠ origin/main. Сделай git pull (или git push) и повтори." >&2
  exit 1
fi

version="${1:-}"
derived=false
if [ -z "$version" ]; then
  # `next` печатает разбор коммитов в stderr — он идёт прямо на терминал, так
  # что видно, из чего получился номер.
  version=$(bash scripts/release-version.sh next)
  derived=true
fi
version="${version#v}"

if ! printf '%s' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-rc\.[0-9]+)?$'; then
  echo "❌ Некорректная версия '$version' (ожидается X.Y.Z или X.Y.Z-rc.N)." >&2
  exit 1
fi

# Версия обязана быть свежее уже выпущенной — иначе парк установит старый код
# поверх мигрированной базы: GitHub отдаёт в releases/latest последний ПО
# ВРЕМЕНИ релиз, а не по номеру. Правило и объяснение — в release-version.sh.
bash scripts/release-version.sh check "$version"

tag="v${version}"
if git rev-parse -q --verify "refs/tags/${tag}" >/dev/null; then
  echo "❌ Тег ${tag} уже существует. Укажи другую версию." >&2
  exit 1
fi

# Пуш тега запускает сборку и публикацию, а парк ставит `releases/latest` сам —
# отозвать это нельзя. Поэтому выведенный автоматически номер подтверждаем, но
# только когда есть кому подтверждать: без терминала (агент, CI) спрашивать
# некого, и вопрос подвесил бы вызов навсегда.
if [ "$derived" = true ] && [ -t 0 ]; then
  printf '→ Резать релиз %s? [y/N] ' "${tag}"
  read -r answer
  case "$answer" in
    [yY] | [yY][eE][sS]) ;;
    *) echo "Отменено. Нужен другой номер — укажи явно: pnpm release X.Y.Z" >&2; exit 1 ;;
  esac
fi

echo "→ Релиз ${tag} с $(git rev-parse --short HEAD)"
git tag -a "${tag}" -m "Freim Deploy ${version}"
git push origin "${tag}"

echo ""
echo "✔ Тег ${tag} запушен — GitHub Actions собирает релиз:"
echo "  https://github.com/ARTFROST1/FreimDeploy/actions/workflows/release.yml"
