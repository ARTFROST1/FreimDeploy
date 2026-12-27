/**
 * Подключение клиентского сервера — цепочка из трёх файлов на трёх языках
 * (BKP-F27, живой прогон 2026-09-02).
 *
 * Панель печатает однострочник (TypeScript), однострочник зовёт `install.sh`
 * (bash) из dist-репозитория, а туда его кладёт релизный workflow (YAML).
 * Общего места у них нет, и именно поэтому цепочка молча порвалась: адрес в
 * `servers.ts` указывал на репозиторий `artfrost/frostdeploy`, которого не
 * существует. Панель при этом рапортовала успех — сервер заводился в базе,
 * ключ генерировался, и только команда, которую владелец шёл выполнять,
 * вела в 404. Ни один тест по этому URL не ходил, а живьём второй сервер не
 * подключали ни разу.
 *
 * Здесь проверяется то, что можно проверить без сети: что три файла говорят
 * об одном и том же адресе и что режим, на который ссылается панель, в
 * скрипте действительно есть.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..', '..');
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');

const installSh = read('scripts/dist/install.sh');
const serversTs = read('server/src/routes/servers.ts');
const releaseYml = read('.github/workflows/release.yml');

/** `DIST_REPO="ARTFROST1/FreimDeploy"` → `ARTFROST1/FreimDeploy`. */
const distRepoFromInstaller = (): string => {
  const m = installSh.match(/^DIST_REPO="([^"]+)"/m);
  expect(m, 'DIST_REPO пропал из install.sh').not.toBeNull();
  return (m as RegExpMatchArray)[1]!;
};

describe('подключение сервера: панель, установщик и релиз говорят об одном адресе', () => {
  it('однострочник панели ведёт в тот же dist-репозиторий, что зашит в установщик', () => {
    const repo = distRepoFromInstaller();
    expect(serversTs).toContain(`raw.githubusercontent.com/${repo}/main/install.sh`);
  });

  it('the root installer matches the source checked by the release workflow', () => {
    expect(read('install.sh')).toEqual(installSh);
    expect(releaseYml).toContain('cmp install.sh scripts/dist/install.sh');
  });

  it('мёртвый адрес не возвращается ни в один из трёх файлов', () => {
    // `artfrost/frostdeploy` — репозиторий, которого нет и не было.
    for (const [name, text] of [
      ['servers.ts', serversTs],
      ['install.sh', installSh],
    ] as const) {
      expect(text, `${name} снова ссылается на несуществующий репозиторий`).not.toContain(
        'raw.githubusercontent.com/artfrost/frostdeploy',
      );
    }
  });
});

describe('install.sh --server: режим, на который ссылается панель', () => {
  it('установщик понимает --server, --user, --pubkey и --dry-run', () => {
    for (const flag of ['--server)', '--user)', '--pubkey)', '--dry-run)']) {
      expect(installSh, `install.sh не разбирает ${flag}`).toContain(flag);
    }
  });

  it('панель зовёт ровно те ключи, которые установщик разбирает', () => {
    expect(serversTs).toContain('bash -s -- --server --user');
    expect(serversTs).toContain('--server --dry-run --user');
  });

  it('режим сервера НЕ ставит панель: он выходит до установки Node/Caddy/юнитов', () => {
    // Иначе подготовка управляемого сервера подняла бы на нём вторую панель.
    const branch = installSh.indexOf('if [[ "${MODE}" == "server" ]]; then\n  log_info');
    const node = installSh.indexOf('# ─── 3. Check / install Node.js');
    expect(branch, 'ветка --server пропала').toBeGreaterThan(-1);
    expect(node).toBeGreaterThan(branch);
    const body = installSh.slice(branch, node);
    expect(body).toContain('exit 0');
  });

  it('bootstrap берётся из РАСПАКОВАННОГО тарбола, а не тянется по сети', () => {
    // Смысл всей правки: рядом с bootstrap оказываются и валидирующие
    // хелперы, и вендоренные restic/sqlite3 — последние по http не
    // доставить в принципе.
    expect(installSh).toContain('/scripts/bootstrap-server.sh');
    expect(installSh).toMatch(/bash "\$\{BOOT\}"/);
  });

  it('подпись проверяется ДО распаковки — и одной функцией на оба режима', () => {
    const verifyAt = installSh.indexOf('verify_release "${tmp_tgz}" "${tmp_sig}"');
    const tarAt = installSh.indexOf('tar -xzf "${tmp_tgz}"');
    expect(verifyAt).toBeGreaterThan(-1);
    expect(tarAt).toBeGreaterThan(verifyAt);
    // Ровно одна копия вшитого ключа в этом файле: третья копия (инвариант 4
    // в docs/map/release-dist.md) разъехалась бы с двумя имеющимися.
    const keys = installSh.match(/BEGIN PUBLIC KEY/g) ?? [];
    expect(keys).toHaveLength(1);
  });
});
