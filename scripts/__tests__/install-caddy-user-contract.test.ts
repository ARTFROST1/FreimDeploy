/**
 * Установка: пользователь, группа и доступ к admin-сокету Caddy.
 *
 * Все три правила ниже добыты одним живым прогоном (2026-09-03, волна 1
 * траектории `docs/testing/TRAJECTORY.md`), и все три невидимы для обычных
 * тестов: они про порядок действий в bash на настоящем хосте, а не про
 * поведение функции. Цепочка, которую они закрывают, разворачивалась так:
 *
 *   1. ручной снос клиентского сервера оставил осиротевшую группу
 *      `frostdeploy` (штатного сноса для такого сервера нет вовсе, PLT-F15);
 *   2. `useradd --system` упал на ней с exit 9 — уже ПОСЛЕ установки Node и
 *      Caddy, то есть на середине (PLT-F14);
 *   3. повторный запуск увидел уже установленный Caddy со штатным
 *      Caddyfile от пакета и объявил его «чужим» (PLT-F13);
 *   4. в этом режиме пропускалось членство в группе `caddy`, но панель всё
 *      равно отдавала Caddy конфиг через ещё открытый TCP 2019 — и этот
 *      конфиг переводил admin API на сокет, открыть который она уже не
 *      могла. Каждый деплой падал на шаге прокси с «HTTP 000» (PLT-F12).
 *
 * Замечания к правкам живут в самих скриптах; здесь — только замок.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..', '..');
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');

const installSh = read('scripts/dist/install.sh');
const bootstrapSh = read('scripts/bootstrap-server.sh');

describe('PLT-F14: осиротевшая группа не роняет установку', () => {
  it.each([
    ['scripts/dist/install.sh', installSh],
    ['scripts/bootstrap-server.sh', bootstrapSh],
  ])('%s заводит группу отдельно и отдаёт её юзеру явно', (_name, text) => {
    expect(text).toMatch(/groupadd\s+--system\s+-f\s+"?\$\{?FD_USER\}?"?/);
    // --gid обязателен: без него useradd снова попытается создать одноимённую
    // группу и снова упадёт на уже существующей.
    expect(text).toMatch(/useradd[\s\S]{0,120}--gid\s+"?\$\{?FD_USER\}?"?/);
  });

  it.each([
    ['scripts/dist/install.sh', installSh],
    ['scripts/bootstrap-server.sh', bootstrapSh],
  ])('%s: groupadd стоит ДО useradd', (_name, text) => {
    // Ищем НАЧАЛО строки: слова `useradd` встречаются и в комментариях, и в
    // тексте про sudoers («удаляются гранты … useradd fd-app-*»), и якорь по
    // подстроке цеплялся за них.
    const g = text.search(/^\s*groupadd --system -f/m);
    const u = text.search(/^\s*useradd --system/m);
    expect(g, 'groupadd пропал').toBeGreaterThan(-1);
    expect(u, 'useradd пропал').toBeGreaterThan(-1);
    expect(g).toBeLessThan(u);
  });
});

describe('PLT-F12: членство в группе caddy выдаётся безусловно', () => {
  it('usermod -aG caddy стоит ВНЕ ветки, которую пропускает foreign-режим', () => {
    const usermod = installSh.indexOf('usermod -aG caddy');
    const foreignBranch = installSh.indexOf('if [[ "${FOREIGN_CADDY}" == "true" ]]; then');
    expect(usermod, 'выдача членства в группе caddy пропала').toBeGreaterThan(-1);
    expect(foreignBranch).toBeGreaterThan(-1);
    // Строго до ветки — значит, выполняется в обоих режимах.
    expect(usermod).toBeLessThan(foreignBranch);
  });

  it('внутри else-ветки второй копии не завелось', () => {
    const all = installSh.match(/usermod -aG caddy/g) ?? [];
    expect(all).toHaveLength(1);
  });
});

describe('PLT-F13: штатный Caddyfile от пакета — не «чужие сайты»', () => {
  it('перед объявлением Caddy чужим проверяется, трогали ли conffile', () => {
    expect(installSh).toContain('caddyfile_is_stock()');
    expect(installSh).toMatch(/dpkg --verify caddy/);
    // Файл, которым dpkg не владеет, — писали руками, он чужой.
    expect(installSh).toMatch(/dpkg -S "\$\{CADDYFILE\}"/);
  });

  it('проверка действительно участвует в решении FOREIGN_CADDY', () => {
    // Слайс между ПРИСВОЕНИЯМИ, а не между любыми вхождениями строки:
    // `FOREIGN_CADDY=true` упоминается ещё и в комментарии выше.
    const from = installSh.search(/^FOREIGN_CADDY=false$/m);
    const to = installSh.search(/^\s+FOREIGN_CADDY=true$/m);
    expect(from).toBeGreaterThan(-1);
    expect(to).toBeGreaterThan(from);
    expect(installSh.slice(from, to)).toContain('! caddyfile_is_stock');
  });
});

/**
 * Снос: PLT-F17. `--purge` рапортовал «deployed sites are gone», а на хосте
 * оставались юзер и группа КАЖДОГО статического проекта — их искали только по
 * строкам `User=` в юнитах, а у статики юнита нет вовсе. Плюс не удалялись
 * `/etc/frostdeploy` и `fd-backup@.timer` (глоб собирал только `*.service`).
 */
describe('PLT-F17: uninstall --purge не оставляет следов', () => {
  const cli = read('scripts/dist/frostdeploy');

  it('проектные юзеры ищутся ещё и по каталогам сайтов, а не только по юнитам', () => {
    // Читаем ФАКТ с диска: /srv/frostdeploy/<проект> принадлежит
    // frostdeploy:fd-<проект>, то есть группа-владелец и есть имя юзера.
    expect(cli).toMatch(/stat -c '%G'/);
    expect(cli).toMatch(/\^fd-\[a-z0-9_-\]\+\$/);
  });

  it('каталоги сайтов собираются ДО того, как purge их удалит', () => {
    const collect = cli.indexOf('site_dirs=(');
    const wipe = cli.indexOf('rm -rf "${SRV_DIR:?}"');
    expect(collect).toBeGreaterThan(-1);
    expect(wipe).toBeGreaterThan(-1);
    expect(collect).toBeLessThan(wipe);
  });

  it('снимаются не только .service, но и таймеры с сокетами', () => {
    expect(cli).toMatch(/leftover=\(\/etc\/systemd\/system\/fd-\*\)/);
  });

  it('осиротевшие группы добиваются явно — и только пустые', () => {
    expect(cli).toContain('groupdel');
    // Пустая группа = четвёртое поле getent пустое. Без этой проверки можно
    // снести группу, в которой ещё кто-то состоит.
    expect(cli).toMatch(/getent group "\$\{leftover_group\}".*cut -d: -f4/);
  });

  it('/etc/frostdeploy удаляется под purge', () => {
    expect(cli).toContain('ETC_DIR="/etc/frostdeploy"');
    expect(cli).toMatch(/rm -rf "\$\{ETC_DIR:\?\}"/);
  });
});

/**
 * Снос, вторая половина: PLT-F20. Тот же прогон 2026-09-03, уже ПОСЛЕ починки
 * F-17: `--purge` отрапортовал «program, data, secrets and deployed sites are
 * gone», а в `/usr/local/lib/frostdeploy` осталось 33 МБ — все root-хелперы и
 * вендоренные restic/sqlite3. Снос убирал sudoers-гранты на них, но не файлы.
 *
 * Почему это чинится, а не списывается на мусор: `install_helper` в
 * `harden-host.sh` отказывается перезаписывать существующий хелпер, если
 * источник не root-owned, — застрявшая копия старой версии способна пережить
 * установку новой.
 */
describe('PLT-F20: uninstall уносит и привилегированную половину', () => {
  const cli = read('scripts/dist/frostdeploy');

  it('каталог root-хелперов объявлен константой и удаляется', () => {
    expect(cli).toContain('HELPER_DIR="/usr/local/lib/frostdeploy"');
    expect(cli).toMatch(/rm -rf "\$\{HELPER_DIR:\?\}"/);
  });

  it('хелперы снимаются в ОБОИХ режимах, а не только под --purge', () => {
    // Хелперы — программа, а не данные: режим без --purge бережёт секреты,
    // базы и код сайтов, и хелперы в этот список не входят. Позиционно это
    // значит «выше ветки purge».
    const removal = cli.indexOf('rm -rf "${HELPER_DIR:?}"');
    const purgeBranch = cli.indexOf('if [[ "${purge}" == "true" ]]; then\n    echo "Purging');
    expect(removal).toBeGreaterThan(-1);
    expect(purgeBranch).toBeGreaterThan(-1);
    expect(removal).toBeLessThan(purgeBranch);
  });

  it('обещание в баннере совпадает с тем, что снос делает', () => {
    // Ровно та связка, на которой F-17 и F-20 и попались: баннер перечисляет
    // удаляемое, и каждая его строка обязана иметь пару в коде ниже.
    expect(cli).toContain('echo "  - ${HELPER_DIR} (root helpers + vendored restic/sqlite3)"');
  });

  it('пустой каталог drop-in Caddy не остаётся — но чужой не трогается', () => {
    expect(cli).toContain('CADDY_OVERRIDE_DIR="/etc/systemd/system/caddy.service.d"');
    // Именно rmdir (снимет только ПУСТОЙ каталог), а не rm -rf: чей-то
    // посторонний override в том же каталоге переживает наш снос.
    expect(cli).toMatch(/rmdir "\$\{CADDY_OVERRIDE_DIR\}"/);
    expect(cli).not.toMatch(/rm -rf "\$\{CADDY_OVERRIDE_DIR/);
  });
});

/**
 * Хвост того же класса, найденный агентом поставки 2026-09-04: PLT-F20 убрала
 * `lib/`, но забыла `bin/`. Платформа кладёт в `/usr/local/bin` РОВНО четыре
 * файла — `frostdeploy`, `frostdeploy-portal` (оба через install.sh /
 * install-portal.sh) и `fd-mtls` + `fd-screenshot-setup` (оба через
 * `install_helper … /usr/local/bin` в harden-host.sh). Снос знал про три из
 * четырёх: `fd-mtls` переживал даже `--purge`.
 *
 * Тест смотрит на ИСТОЧНИК, а не на список: он вычитывает из harden-host.sh
 * все `install_helper <имя> /usr/local/bin` и требует пару в сносе. Пятый
 * такой хелпер, добавленный завтра, свалит этот тест, а не проживёт год
 * незамеченным — ровно то, чего не хватило в F-20.
 */
describe('снос уносит ВСЁ, что платформа кладёт в /usr/local/bin', () => {
  const cli = read('scripts/dist/frostdeploy');
  const harden = read('scripts/harden-host.sh');

  const shipped = [...harden.matchAll(/^install_helper\s+(\S+)\s+\/usr\/local\/bin/gm)].map(
    (m) => m[1]!,
  );

  it('harden-host.sh кладёт в bin хотя бы fd-mtls и fd-screenshot-setup', () => {
    expect(shipped).toContain('fd-mtls');
    expect(shipped).toContain('fd-screenshot-setup');
  });

  it.each(shipped)('снос удаляет /usr/local/bin/%s', (name) => {
    // Через переменную или литералом — неважно; важно, что путь упомянут в
    // команде удаления внутри cmd_uninstall.
    const uninstall = cli.slice(cli.indexOf('cmd_uninstall()'), cli.indexOf('cmd="${1:-help}"'));
    const constant = new RegExp(`^([A-Z_]+)="/usr/local/bin/${name}"`, 'm').exec(cli)?.[1];
    const removed =
      uninstall.includes(`rm -f /usr/local/bin/${name}`) ||
      (constant !== undefined && uninstall.includes(`rm -f "\${${constant}}"`));
    expect(removed).toBe(true);
  });

  it('fd-mtls снимается в ОБОИХ режимах, а не только под --purge', () => {
    const uninstall = cli.slice(cli.indexOf('cmd_uninstall()'), cli.indexOf('cmd="${1:-help}"'));
    const removal = uninstall.indexOf('rm -f "${MTLS_BIN}"');
    const purgeBranch = uninstall.indexOf('if [[ "${purge}" == "true" ]]; then\n    echo "Purging');
    expect(removal).toBeGreaterThan(-1);
    expect(purgeBranch).toBeGreaterThan(-1);
    expect(removal).toBeLessThan(purgeBranch);
  });

  it('баннер обещает fd-mtls — иначе снова разъедется обещание и дело', () => {
    expect(cli).toContain('${MTLS_BIN}"');
  });
});
