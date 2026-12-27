/**
 * Самообновление панели (спека docs/superpowers/specs/2026-09-07-self-update-design.md).
 *
 * Панель НЕ обновляет себя сама: она просит systemd запустить root-юнит
 * `fd-selfupdate.service` (`ExecStart=/usr/local/bin/frostdeploy update`) —
 * это разрешено существующим sudoers-глобом `systemctl start fd-*`. Имя юнита
 * — имя с диска (AGENTS.md): не переименовывать.
 */
export const SELF_UPDATE_UNIT = 'fd-selfupdate.service';

/**
 * Откуда панель читает `releases/latest`. KEEP IN SYNC со `scripts/dist/frostdeploy`
 * (`DIST_REPO`) и `scripts/dist/install.sh`: общий файл им подключить
 * неоткуда, а замок — `scripts/__tests__/selfupdate-contract.test.ts`.
 * Репозиторий `ARTFROST1/FrostDeploy` создавать НЕЛЬЗЯ НИКОГДА (release-dist.md, инвариант 12).
 */
export const SELF_UPDATE_DIST_REPO = 'ARTFROST1/FreimDeploy';

/**
 * Окно автообновления, локальное время хоста панели, `[startHour, endHour)`.
 * После `fd-backup@.timer` (02:30 + до 30 мин разброса): рестарт панели не
 * должен рвать ночной снимок. Решение владельца 2026-09-07: окно фиксировано,
 * настройка из UI — хвост в ROADMAP §1.10.
 */
export const SELF_UPDATE_AUTO_WINDOW = { startHour: 4, endHour: 5 } as const;

/** Ключи KV-таблицы `settings`. Клиент пишет только `autoEnabled` (через PUT /api/settings). */
export const SELF_UPDATE_SETTING_KEYS = {
  autoEnabled: 'self_update_auto_enabled',
  latest: 'self_update_latest',
  lastRun: 'self_update_last_run',
} as const;
