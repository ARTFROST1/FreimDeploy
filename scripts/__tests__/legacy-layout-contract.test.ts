import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { PANEL_ACCOUNT } from '../../packages/shared/src/validators/paths';
import {
  platformAddresses,
  suggestAdminDomain,
} from '../../packages/shared/src/validators/platform-domain';
import {
  instanceFromTags,
  instanceTag,
  resticBin,
} from '../../server/src/services/backup-restic-env';
import { RESTORE_APPLY_HELPER } from '../../server/src/services/backup-restore';
import { DEFAULT_SITES_ROOT } from '../../server/src/services/backup-provision';

/**
 * ЗАМОК ЛЕГАСИ-РАСКЛАДКИ. Фаза 0 переименования FrostDeploy → Freim Deploy.
 *
 * Продукт переименовывается, но живые машины парка — нет. На них уже стоит
 * СТАРЫЙ код: установленный CLI `/usr/local/bin/frostdeploy`, юниты systemd,
 * unix-аккаунт, файл sudoers, бэкапы в S3 и restic-репозитории, репозитории
 * клиентов с `frostdeploy.json`. Этот код мы обновить задним числом не можем
 * ни при каких условиях: он не в нашем репозитории, он уже на чужом диске.
 *
 * До этого теста ни одно из этих имён не было запиннено НИГДЕ. Глобальная
 * замена `frostdeploy` → `freim` прошла бы зелёным CI и убила бы парк молча:
 * обновление разваливается между `tar -xzf` и переключением симлинка, то есть
 * ровно там, где автооткат уже не срабатывает.
 *
 * Поэтому здесь три вещи:
 *   1) имена присутствуют дословно там, где они являются контрактом;
 *   2) дефолты, доступные как рантайм-экспорт, всё ещё легаси-значения;
 *   3) ИНВАРИАНТ ДВУСТОРОННОСТИ: файл легаси-контракта, в котором появилось
 *      новое имя, обязан сохранить и старое.
 *
 * Что тут НЕ пиннится: интерфейс, тексты, бренд, README. Они законно станут
 * Freim в фазе 2 — этот файл про форматы данных и контракты с чужими
 * системами, а не про то, как продукт называется на экране.
 *
 * ОТДЕЛЬНО, без ассерта: `$schema: https://frostdeploy.dev/schema/v1.json`.
 * Эта строка стоит в `frostdeploy.json` внутри КЛИЕНТСКИХ репозиториев, до
 * которых мы не дотянемся. Менять её в схеме нельзя; при этом чей это домен
 * после переименования — вопрос ещё не решённый, и решать его надо раньше,
 * чем кто-нибудь захочет «заодно поправить и ссылку».
 *
 * Список замороженного и почему — docs/superpowers/ROADMAP.md, волна
 * переименования.
 */

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const read = (rel: string) => readFileSync(path.join(ROOT, rel), 'utf8');

/**
 * Файл легаси-контракта → строки, которые в нём обязаны стоять дословно.
 *
 * Только `scripts/dist/**`, никогда `scripts/frostdeploy*` и
 * `scripts/install*.sh` в корне `scripts/`: там мёртвые остатки v1, в тарбол
 * едет именно `scripts/dist/`.
 */
const LITERAL_PINS: Array<[file: string, needles: string[], why: string]> = [
  [
    'build/assemble.sh',
    [
      // Каталог ВНУТРИ тарбола. Старый CLI делает `mv .../frostdeploy-<v>` —
      // не найдёт, и обновление умрёт после распаковки.
      'STAGE="${ROOT}/dist/stage/frostdeploy-${VERSION}"',
      'tar -czf "${TARBALL}" -C "${ROOT}/dist/stage" "frostdeploy-${VERSION}"',
      // Имя тарбола: по его суффиксу старый CLI выбирает ассет релиза.
      'TARBALL="${ROOT}/dist/frostdeploy-${VERSION}-${PLATFORM}.tar.gz"',
    ],
    'имя каталога и тарбола читает уже установленный на чужих машинах CLI',
  ],
  [
    'scripts/dist/install.sh',
    [
      'INSTALL_DIR="/opt/frostdeploy"',
      'DATA_DIR="/var/lib/frostdeploy"',
      // DIST_REPO здесь БОЛЬШЕ НЕ ПИННИТСЯ — см. комментарий ниже по файлу
      // («Почему DIST_REPO выпал из пинов»).
      'SERVICE_NAME="frostdeploy"',
      'FD_USER="frostdeploy"',
      'mv "${RELEASES_DIR}/frostdeploy-${VERSION}"',
    ],
    'установщик обязан попадать в ту же раскладку, что и уже стоящие установки',
  ],
  [
    'scripts/dist/frostdeploy',
    [
      'INSTALL_DIR="/opt/frostdeploy"',
      'DATA_DIR="/var/lib/frostdeploy"',
      'PORTAL_DATA_DIR="/var/lib/frostdeploy-portal"',
      // DIST_REPO здесь БОЛЬШЕ НЕ ПИННИТСЯ — см. комментарий ниже по файлу.
      'SERVICE="frostdeploy"',
      'FD_UNIX_USER="frostdeploy"',
      'SRV_DIR="/srv/frostdeploy"',
      'SUDOERS_FILE="/etc/sudoers.d/frostdeploy"',
      'mv "${RELEASES_DIR}/frostdeploy-${VERSION}"',
      // Юзер И ГРУППА: на старых машинах аккаунт называется так и переименован
      // быть не может — под ним лежит /opt/frostdeploy и работают юниты.
      'chown -R frostdeploy:frostdeploy',
      '/usr/local/bin/frostdeploy',
    ],
    'новый CLI ставится поверх старого и обязан описывать ТУ ЖЕ машину',
  ],
  [
    'server/src/lib/systemd.ts',
    // Юниты уже развёрнутых сайтов называются frostdeploy-<project>. Смена
    // префикса = панель перестаёт видеть свои же живые сервисы.
    ["const SERVICE_PREFIX = 'frostdeploy-';"],
    'префикс юнитов уже созданных сайтов',
  ],
  [
    'packages/shared/src/validators/paths.ts',
    ["export const PANEL_ACCOUNT = 'frostdeploy';"],
    'аккаунт панели на живых хостах',
  ],
  [
    'packages/shared/src/validators/platform-domain.ts',
    // Поддомен панели: у живых установок сертификат и DNS уже на этом имени.
    ['`frostdeploy.${v}`'],
    'поддомен панели, на который уже выпущен сертификат',
  ],
  [
    'server/src/services/s3-backup-service.ts',
    [
      "const KEY_PREFIX = 'frostdeploy/';",
      String.raw`const OBJECT_RE = /^frostdeploy\/fd-backup-[\dT-]+\.db\.enc$/;`,
    ],
    'смена префикса = старые копии не перечисляются: ретенция не чистит, восстановление показывает «бэкапов нет»',
  ],
  [
    'server/src/services/backup-provision.ts',
    ["export const DEFAULT_SITES_ROOT = '/srv/frostdeploy';"],
    'корень сайтов, который уже прописан в /etc/frostdeploy/backup.conf на хостах',
  ],
  [
    'server/src/services/backup-restic-env.ts',
    ['`instance:${instance}`'],
    'по тегам instance: фильтруются снимки в ОБЩЕМ restic-репозитории',
  ],
  [
    'scripts/fd-backup',
    [
      '--tag fd --tag "instance:${INSTANCE}"',
      // Конфиг и состояние агент читает с ХОСТА: их положил туда предыдущий
      // harden-host.sh, а не текущий релиз.
      'CONF_DIR="${FD_BACKUP_CONF_DIR:-/etc/frostdeploy/backup}"',
      'STATE_DIR="${FD_BACKUP_STATE_DIR:-/var/lib/frostdeploy-backup}"',
    ],
    'агент помечает снимки этими тегами и читает конфиг с хоста; prune другого слоя ориентируется на теги',
  ],
  [
    'server/src/services/backup-crypto.ts',
    // Магия контейнера. Смена = все уже снятые offsite-копии нечитаемы.
    ["const MAGIC = Buffer.from('FDBK1');", "const MAGIC2 = Buffer.from('FDBK2');"],
    'магия контейнера бэкапов: смена = все старые бэкапы нечитаемы',
  ],
  [
    'server/src/pipeline/deploy-pipeline.ts',
    ["'frostdeploy.json'"],
    'файл лежит в репозиториях клиентов; переименование ломает каждый существующий проект',
  ],
  [
    'server/src/services/detector-service.ts',
    ["reader.read('frostdeploy.json')"],
    'тот же файл-контракт читает детектор',
  ],
  [
    'scripts/harden-host.sh',
    [
      'SUDOERS_FILE="/etc/sudoers.d/frostdeploy"',
      // Каталог хелперов и каталог конфигов: их абсолютные пути вшиты в sudoers
      // на живых хостах, а sudo сверяет путь БУКВАЛЬНО.
      'install -d -m 0755 -o root -g root /usr/local/lib/frostdeploy /etc/frostdeploy',
      'install_file /etc/frostdeploy/base-dirs 0644',
      'BACKUP_CONF_DIR="/etc/frostdeploy/backup"',
      'BACKUP_STATE_DIR="/var/lib/frostdeploy-backup"',
      // Состав аллоулиста: каждая строка — грант на КОНКРЕТНЫЙ абсолютный путь.
      '${FD_USER} ALL=(root) NOPASSWD: /usr/local/lib/frostdeploy/fd-install-unit',
      '${FD_USER} ALL=(root) NOPASSWD: /usr/local/lib/frostdeploy/fd-create-user',
      '${FD_USER} ALL=(root) NOPASSWD: /usr/local/lib/frostdeploy/fd-run-build',
      '${FD_USER} ALL=(root) NOPASSWD: /usr/local/lib/frostdeploy/fd-backup-config',
      '${FD_USER} ALL=(root) NOPASSWD: /usr/local/lib/frostdeploy/fd-restore-apply',
      '${FD_USER} ALL=(root) NOPASSWD: /usr/local/lib/frostdeploy/fd-db',
      // Здесь была строка `${BACKUP_USER} … fd-db --dump *`. Она снята
      // 2026-09-02 (§6.23, BKP-F24) — и это ЕДИНСТВЕННЫЙ законный повод
      // убрать запись из замороженного списка: не переименование, а грант,
      // которым нельзя было воспользоваться. Юнит агента держит
      // `NoNewPrivileges=yes`, а `sudo` — setuid; ядро под этим флагом
      // повышения привилегий не даёт, так что строка была недостижима на
      // любом хосте и три недели молча роняла дампы всех управляемых баз.
      // Агент теперь ходит своей ролью Postgres по локальному сокету.
      // Совместимость со старыми хостами не страдает: лишний грант в уже
      // установленном sudoers остаётся лежать и ничего не ломает, а новый
      // путь его не использует.
      // Глоб fd-* у systemctl: им панель управляет юнитами УЖЕ развёрнутых
      // сайтов. Сменишь префикс — старые сайты выпадут из гранта.
      '/usr/local/lib/frostdeploy/fd-systemctl',
    ],
    'аллоулист sudoers: старый файл на живой машине переживёт переименование и останется действующим вечно',
  ],
  [
    'scripts/fd-install-unit',
    ['BASE_DIRS_FILE="/etc/frostdeploy/base-dirs"'],
    'хелпер читает список разрешённых корней с ХОСТА, а не из релиза',
  ],
  [
    'scripts/fd-create-user',
    ['BASE_DIRS_FILE="/etc/frostdeploy/base-dirs"'],
    'тот же хостовый файл читает второй хелпер',
  ],
  [
    'scripts/fd-backup-config',
    [
      'CONF_DIR="${FD_BACKUP_CONFIG_DIR:-/etc/frostdeploy/backup}"',
      'PATH_PREFIXES=("/var/lib/caddy" "/etc/frostdeploy")',
    ],
    'учётки S3 и пароль restic-репозитория уже лежат по этому пути (0700 root)',
  ],
  [
    'server/src/pipeline/unix-user.ts',
    ["process.env.FD_USER_HELPER || '/usr/local/lib/frostdeploy/fd-create-user'"],
    'дефолт обязан остаться легаси: sudoers на живом хосте пинит именно этот абсолютный путь',
  ],
  [
    'server/src/pipeline/build-user.ts',
    [
      "process.env.FD_BUILD_HELPER || '/usr/local/lib/frostdeploy/fd-run-build'",
      "process.env.FD_USER_HELPER || '/usr/local/lib/frostdeploy/fd-create-user'",
    ],
    'дефолт обязан остаться легаси: промах по пути = sudo отказывает, сборка съезжает под аккаунт панели',
  ],
  [
    'server/src/pipeline/systemd-unit.ts',
    ["process.env.FD_UNIT_HELPER || '/usr/local/lib/frostdeploy/fd-install-unit'"],
    'дефолт обязан остаться легаси: другого способа поставить юнит сайта нет',
  ],
  [
    'server/src/services/database-service.ts',
    ["process.env.FD_DB_HELPER || '/usr/local/lib/frostdeploy/fd-db'"],
    'дефолт обязан остаться легаси: управляемый PostgreSQL ходит только через этот путь',
  ],
  [
    'server/src/services/backup-restore.ts',
    ["export const RESTORE_APPLY_HELPER = '/usr/local/lib/frostdeploy/fd-restore-apply';"],
    'дефолт обязан остаться легаси: восстановление применяется только этим хелпером',
  ],
  [
    'server/src/pipeline/caddy-config.ts',
    [
      "process.env.FD_MTLS_CA_FILE || '/etc/frostdeploy/mtls/ca.crt'",
      "process.env.FD_MTLS_TRUST_BUNDLE || '/etc/frostdeploy/mtls/trusted-clients.pem'",
    ],
    'CA и бандл доверия уже лежат по этим путям; под ProtectSystem=strict промах читается не как ошибка, а как «файла нет» — отзыв доступа перестаёт работать молча',
  ],
  [
    'server/src/services/cms-service.ts',
    [
      "const SERVICE_NAME = 'fd-portal';",
      "'/var/lib/frostdeploy-portal'",
      'User=frostdeploy',
      'WorkingDirectory=/opt/frostdeploy/current/portal',
      'EnvironmentFile=/var/lib/frostdeploy-portal/portal.env',
      "process.env.FD_UNIT_HELPER || '/usr/local/lib/frostdeploy/fd-install-unit'",
    ],
    'юнит и каталог данных портала уже существуют на машинах с установленным CMS',
  ],

  // ── Контракт панель↔портал: колонки portal.db и имена полей на проводе ──
  //
  // Панель и портал — ДВА ПРОЦЕССА РАЗНЫХ ВЕРСИЙ: они деплоятся раздельно и
  // общаются этими именами по HTTP. Переименование одной стороны разводит их
  // молча: провижининг клиента вернёт 400 на поле, «которого нет», а
  // syncPortalSiteUrls перестанет находить проект и тихо посчитает всех
  // клиентов пропущенными — ни одной ошибки в логе.
  [
    'client-portal/src/db/schema.ts',
    [
      "frostdeployBaseUrl: text('frostdeploy_base_url')",
      "frostdeployProjectId: text('frostdeploy_project_id')",
      "frostdeployApiKeyEncrypted: text('frostdeploy_api_key_encrypted')",
    ],
    'колонки portal.db, уже созданные на живых машинах',
  ],
  [
    'client-portal/src/db/migrations/0000_harsh_skullbuster.sql',
    [
      '`frostdeploy_base_url` text NOT NULL',
      '`frostdeploy_project_id` text NOT NULL',
      '`frostdeploy_api_key_encrypted` text NOT NULL',
    ],
    'ЗАСТЫВШИЙ снапшот: это буквально то, что уже лежит в portal.db на живых машинах — переписать его задним числом нельзя, drizzle его больше не перегенерирует',
  ],
  [
    'client-portal/src/routes/admin.ts',
    [
      'frostdeployBaseUrl: z.string().min(1),',
      'frostdeployProjectId: z.string().min(1),',
      'frostdeployApiKey: z.string().min(1),',
    ],
    'портал ПРИНИМАЕТ эти имена от панели другой версии',
  ],
  [
    'server/src/routes/projects.ts',
    ['frostdeployBaseUrl:', 'frostdeployProjectId: projectId,', 'frostdeployApiKey,'],
    'панель ОТПРАВЛЯЕТ эти имена порталу другой версии',
  ],
  [
    'server/src/routes/cms.ts',
    ['frostdeployProjectId: string;', 'client.frostdeployProjectId'],
    'панель ЧИТАЕТ это имя из ответа портала другой версии',
  ],
];

/**
 * ПОЧЕМУ DIST_REPO ВЫПАЛ ИЗ ПИНОВ (31.08.2026).
 *
 * До этого коммита `scripts/dist/install.sh` и `scripts/dist/frostdeploy`
 * пиннились на `DIST_REPO="ARTFROST1/FrostDeploy"`. Пин снят намеренно: обе
 * строки теперь `ARTFROST1/FreimDeploy` — публичный репозиторий с дистрибутивом
 * переименован, и это значение получают НОВЫЕ установки.
 *
 * Почему живые машины это переживут — единственный вопрос, который тут вообще
 * имеет значение:
 *
 *   • В `/usr/local/bin/frostdeploy` на каждой машине парка зашито СТАРОЕ имя.
 *     Мы этот файл не перепишем задним числом ничем: он на чужом диске.
 *   • GitHub при переименовании репозитория держит редирект со старого имени
 *     на числовой id — вечно, пока имя не занято кем-то ещё. Проверено живыми
 *     запросами: через редирект работают `releases/latest`, скачивание тарбола
 *     и скачивание подписи; стенд обновился СТАРЫМ CLI уже после переименования.
 *
 * Отсюда правило, которое дороже любого теста здесь:
 *   ⚠ РЕПОЗИТОРИЙ С ИМЕНЕМ `FrostDeploy` ПОД АККАУНТОМ ARTFROST1 СОЗДАВАТЬ
 *     НЕЛЬЗЯ НИКОГДА. Новый репозиторий со старым именем мгновенно убивает
 *     редирект — и весь парк разом теряет `frostdeploy update`, молча.
 *     Старое имя не освободилось: оно занято редиректом навсегда.
 *
 * Это единственный случай во всём файле, когда легаси-значение живёт НЕ в нашем
 * репозитории, а во внешней системе (в таблице редиректов GitHub). Пиннить его
 * здесь стало нечем: у нас лежит новое значение, старое лежит на чужих машинах.
 * Всё остальное в LITERAL_PINS осталось нетронутым, инвариант двусторонности —
 * тоже: оба скрипта по-прежнему полны легаси-имён и обязаны такими остаться.
 */

/** Ровно те файлы, что перечислены выше — база для инварианта двусторонности. */
const LEGACY_CONTRACT_FILES = LITERAL_PINS.map(([file]) => file);

describe('легаси-контракт: старые имена присутствуют дословно', () => {
  for (const [file, needles, why] of LITERAL_PINS) {
    describe(`${file} — ${why}`, () => {
      const source = read(file);
      for (const needle of needles) {
        it(`содержит ${needle}`, () => {
          expect(
            source.includes(needle),
            `${file}: строка «${needle}» пропала.\n` +
              `Это ЗАМОРОЖЕННЫЙ контракт (${why}).\n` +
              'Если сюда привело переименование продукта — старое имя должно ' +
              'остаться, новое добавляется рядом, а не вместо.',
          ).toBe(true);
        });
      }
    });
  }
});

/**
 * Полезная нагрузка тарбола.
 *
 * `build/assemble.sh` кладёт `scripts/dist/*` ПЛОСКО в `scripts/` тарбола,
 * плюс `scripts/prepare-host.sh` из корня. Уже установленный на чужих машинах
 * CLI (снято с боевого сервера, установка из rc.88) при обновлении делает
 * буквально:
 *
 *   bash    "<релиз>/scripts/prepare-host.sh"
 *   install "<релиз>/scripts/frostdeploy.service" → /etc/systemd/system/...
 *   install "<релиз>/scripts/fd-portal.service"   → /etc/systemd/system/...
 *   install "<релиз>/scripts/frostdeploy"         → /usr/local/bin/frostdeploy
 *   install "<релиз>/scripts/frostdeploy-portal"  → /usr/local/bin/...
 *
 * Этот список читает КОД, КОТОРОГО НЕТ В НАШЕМ РЕПОЗИТОРИИ и который мы
 * никогда не сможем обновить задним числом. Переименуй `scripts/dist/frostdeploy`
 * — и `install` не найдёт исходник: на машине останется СТАРЫЙ CLI при новом
 * релизе, то есть самообновление парка кончится навсегда и молча.
 *
 * Обрати внимание на асимметрию: юнит панели — `frostdeploy.service`, юнит
 * портала — `fd-portal.service`. Выглядит небрежностью, но это контракт;
 * «причесать» его нельзя.
 */
describe('полезная нагрузка тарбола: имена файлов, которые ищет уже установленный CLI', () => {
  const REQUIRED_IN_DIST = [
    'frostdeploy', // → /usr/local/bin/frostdeploy
    'frostdeploy-portal', // → /usr/local/bin/frostdeploy-portal
    'frostdeploy.service', // → /etc/systemd/system/frostdeploy.service
    'fd-portal.service', // → /etc/systemd/system/fd-portal.service (НЕ frostdeploy-portal.service)
  ];

  for (const name of REQUIRED_IN_DIST) {
    it(`scripts/dist/${name} существует`, () => {
      expect(
        existsSync(path.join(ROOT, 'scripts', 'dist', name)),
        `scripts/dist/${name} пропал или переименован. Этот путь ищет уже ` +
          'установленный на чужих машинах CLI при `frostdeploy update`: ' +
          '`install -m … "<релиз>/scripts/' +
          name +
          '"`. Не найдя исходник, обновление оставит на машине старый файл ' +
          'при новом релизе — починить это удалённо будет уже нечем.',
      ).toBe(true);
    });
  }

  it('scripts/prepare-host.sh существует (его тарбол берёт из корня scripts/)', () => {
    expect(
      existsSync(path.join(ROOT, 'scripts', 'prepare-host.sh')),
      'scripts/prepare-host.sh пропал. Старый CLI запускает его первым делом ' +
        'после распаковки: `bash "<релиз>/scripts/prepare-host.sh"`.',
    ).toBe(true);
  });

  it('assemble.sh кладёт эти файлы ПЛОСКО в scripts/ тарбола', () => {
    const assemble = read('build/assemble.sh');
    // Плоская раскладка — часть контракта: старый CLI ищет
    // <релиз>/scripts/<имя>, без промежуточного каталога dist/. Проверяем
    // НАМЕРЕНИЕ, а не одну строку кода: копия раскрывается через
    // nullglob-массив (2026-09-03), и цитата целой строки ломалась бы на
    // любой правке её формы, ничего не говоря о самой раскладке.
    expect(assemble).toContain('"${ROOT}/scripts/dist/"*');
    expect(assemble).toContain('"${STAGE}/scripts/"');
    expect(assemble).not.toContain('${STAGE}/scripts/dist');
    expect(assemble).toContain('cp "${ROOT}/scripts/prepare-host.sh"');
    // Промах glob'а обязан РОНЯТЬ сборку. Здесь однажды стояло
    // `2>/dev/null || true`: тарбол без серверного CLI, юнитов и root-
    // хелперов собирался при полностью зелёном CI, и smoke-тест этого не
    // видел — он поднимает панель и портал, а в scripts/ не заглядывает.
    expect(assemble).not.toMatch(/scripts\/dist\/"\*[^\n]*\|\|\s*true/);
  });
});

describe('легаси-контракт: дефолты остались legacy (рантайм-значения, не текст)', () => {
  it('PANEL_ACCOUNT — аккаунт панели на живых хостах', () => {
    expect(PANEL_ACCOUNT).toBe('frostdeploy');
  });

  it('suggestAdminDomain даёт поддомен панели, на который уже выпущен сертификат', () => {
    expect(suggestAdminDomain('example.com')).toBe('frostdeploy.example.com');
    // Платформенный домен, который сам уже поддомен, остаётся собой.
    expect(suggestAdminDomain('deploy.example.com')).toBe('deploy.example.com');
    expect(platformAddresses('example.com')?.panel).toBe('frostdeploy.example.com');
  });

  it('теги restic — instance:platform / instance:sites', () => {
    expect(instanceTag('platform')).toBe('instance:platform');
    expect(instanceTag('sites')).toBe('instance:sites');
    // Обратная операция читает снимки, снятые СТАРЫМ агентом.
    expect(instanceFromTags(['fd', 'instance:sites'])).toBe('sites');
    expect(instanceFromTags(['fd', 'instance:platform'])).toBe('platform');
  });

  it('DEFAULT_SITES_ROOT — корень сайтов, уже прописанный в backup.conf на хостах', () => {
    expect(DEFAULT_SITES_ROOT).toBe('/srv/frostdeploy');
  });

  it('RESTORE_APPLY_HELPER — абсолютный путь, который пинит sudoers живого хоста', () => {
    expect(RESTORE_APPLY_HELPER).toBe('/usr/local/lib/frostdeploy/fd-restore-apply');
  });

  it('resticBin() без переопределения даёт вендоренный бинарь по легаси-пути', () => {
    // Именно с ПУСТЫМ окружением: в фазе 1 такие места станут резолверами, и
    // проверять надо не наличие переменной, а то, куда указывает ДЕФОЛТ.
    const saved = process.env.FD_RESTIC_BIN;
    delete process.env.FD_RESTIC_BIN;
    try {
      expect(resticBin()).toBe('/usr/local/lib/frostdeploy/restic');
    } finally {
      if (saved !== undefined) process.env.FD_RESTIC_BIN = saved;
    }
  });
});

/**
 * ИНВАРИАНТ ДВУСТОРОННОСТИ — то, ради чего написан весь файл.
 *
 * Переименование делается не заменой, а обучением продукта жить под двумя
 * именами. Значит в файле легаси-контракта новое имя может появиться только
 * ВМЕСТЕ со старым: старое обслуживает уже живые машины, новое — те, что
 * появятся после. Файл, где остался только Freim, — это забытый парк.
 */
/**
 * Сторож собран по буквам намеренно — и вот почему.
 *
 * Учение 2026-08-31: полная СОГЛАСОВАННАЯ замена по всему репозиторию (тексты
 * плюс имена файлов, так что всё компилируется и импортируется) оставила
 * зелёными 3971 тест из 3996. Упал только этот блок. Дословные пины выше не
 * упали ни разу: та же замена переписала и их ожидания, и они честно сошлись
 * сами с собой. Устоял этот блок ровно потому, что сравнивает ДВА имени между
 * собой, а не строку с эталоном.
 *
 * Отсюда правило: слова, по которым сторож отличает старое имя от нового, не
 * должны лежать в файле как слова — иначе следующая глобальная замена
 * перепишет вместе со сторожимым и самого сторожа, и блок начнёт спрашивать
 * «если появился freim — freim обязан остаться», то есть всегда проходить.
 * Поэтому оба слова собираются из букв.
 */
const LEGACY = ['f', 'r', 'o', 's', 't'].join('');
const RENAMED = ['f', 'r', 'e', 'i', 'm'].join('');
const mentions = (source: string, token: string) => new RegExp(token, 'i').test(source);

describe(`инвариант двусторонности: новое имя не вытесняет старое`, () => {
  for (const file of LEGACY_CONTRACT_FILES) {
    it(`${file}: если появился ${RENAMED} — ${LEGACY} обязан остаться`, () => {
      const source = read(file);
      if (!mentions(source, RENAMED)) return; // фаза 0: нового имени ещё нет — норма

      expect(
        mentions(source, LEGACY),
        `${file} содержит новое имя (${RENAMED}), но потерял старое (${LEGACY}).\n\n` +
          'Это файл ЛЕГАСИ-КОНТРАКТА: его читают машины, которые обновить ' +
          'задним числом нельзя — уже установленный CLI, уже созданные юниты и ' +
          'unix-аккаунты, уже снятые бэкапы, уже лежащие в репозиториях ' +
          'клиентов frostdeploy.json.\n\n' +
          'Что делать: верни старое имя и ДОБАВЬ новое рядом (совместимость в ' +
          'обе стороны — читаем оба, пишем старое), а не заменяй одно другим. ' +
          'Если имя в этом файле действительно перестало быть контрактом — ' +
          'сначала убери файл из LITERAL_PINS в этом тесте, отдельным коммитом ' +
          'и с объяснением, почему живые машины это переживут.',
      ).toBe(true);
    });
  }
});
