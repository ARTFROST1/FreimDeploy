# deploy/ — каркас развёртывания на свой VDS (фолбэк)

> ⚠️ Штатный путь деплоя — панель **Freim Deploy** (`frostdeploy.json` в корне,
> см. `docs/DEPLOYMENT.md`). Этот каркас — для проектов вне Freim Deploy и как
> референс Caddy-конфига (заголовки, кэш).

Готовые параметризованные файлы для деплоя сайта на собственный сервер
(Debian/Ubuntu + Caddy). Работает для **статики** (Caddy раздаёт `dist/`) и для
**SSR** (Node под systemd + Caddy reverse_proxy).

Полное пошаговое руководство — **[../docs/SERVER_DEPLOYMENT.md](../docs/SERVER_DEPLOYMENT.md)**.

## Что здесь

| Файл | Назначение |
| --- | --- |
| `config.env.example` | Конфиг деплоя → скопировать в `config.env` (в .gitignore) |
| `deploy.sh` | Сборка локально + доставка на сервер (static/ssr) |
| `server-setup.sh` | Разовая подготовка сервера (юзер, каталоги, sudoers) — запускать НА сервере от root |
| `systemd/astro-site.service` | Шаблон systemd-юнита (только SSR) |
| `caddy/Caddyfile.snippet` | Caddy-блоки: вариант A (статика) и вариант B (SSR) |
| `github-deploy.yml` | CI/CD через GitHub Actions → копировать в `.github/workflows/` |

## Плейсхолдеры

| Плейсхолдер | Пример | Где |
| --- | --- | --- |
| `{SITE_NAME}` | `mysite` | пути, имя сервиса, лог |
| `{DOMAIN}` | `mysite.ru` | Caddy, основной домен `www.{DOMAIN}` |
| `{PORT}` | `4322` | порт Node (SSR), уникальный на сервере |

## Быстрый старт

```bash
# 0) локально
cp deploy/config.env.example deploy/config.env   # заполнить SSH_HOST, SITE_NAME, DOMAIN, MODE…

# 1) на сервере (один раз, от root)
SITE_NAME=mysite DOMAIN=mysite.ru MODE=static sudo -E bash server-setup.sh
#    затем добавить Caddy-блок из caddy/Caddyfile.snippet и reload caddy
#    (для SSR — ещё systemd-юнит и .env, см. SERVER_DEPLOYMENT.md)

# 2) деплой (с локальной машины, сколько угодно раз)
./deploy/deploy.sh
```

> `deploy.sh` и `server-setup.sh` — исполняемые: `chmod +x deploy/*.sh`.
