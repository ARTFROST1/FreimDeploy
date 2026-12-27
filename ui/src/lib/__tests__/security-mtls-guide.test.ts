/**
 * Инструкция «Как добавить устройство» на странице «Безопасность» — drift-guard
 * по тексту `.tsx` (jsdom в `ui` не поднимается, инвариант 5 docs/map/ui.md).
 *
 * F-27: инструкция начиналась с `sudo fd-mtls issue macbook`, хотя без
 * `fd-mtls init` центра сертификации не существует и `issue` отказывает
 * (`require_ca` в `scripts/fd-mtls`). Смягчение было: когда CA нет,
 * `mtls-service.ts` кладёт в `blockers` строку с нужной командой, и панель её
 * показывает. Но блокер — это ОТВЕТ НА ОШИБКУ, а инструкция читается ДО
 * ошибки: человек шёл выполнять первый пункт, получал отказ и только потом
 * узнавал, что был нулевой шаг.
 *
 * Порядок шагов тут не косметика: каждый следующий физически невозможен без
 * предыдущего.
 *
 * **Где что искать после волны 5.** Подписи инструкции уехали в словарь
 * (`ui/src/i18n/platform.ts`), а КОМАНДЫ остались в разметке — и это не
 * случайность, а правило: `sudo fd-mtls init` набирают на сервере, переводить
 * его нельзя. Поэтому порядок шагов по-прежнему читается из `.tsx`, а слова
 * вокруг них — из словаря. Искать текст только в `.tsx` теперь значило бы
 * получить «строки нет» на строку, которая просто переехала.
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it, expect } from 'vitest';

import { ru } from '@/i18n';

const SRC = resolve(import.meta.dirname, '../..');
const REPO = resolve(SRC, '../..');
const page = readFileSync(join(SRC, 'pages/security.tsx'), 'utf8');
const helper = readFileSync(join(REPO, 'scripts/fd-mtls'), 'utf8');
const service = readFileSync(join(REPO, 'server/src/services/mtls-service.ts'), 'utf8');

describe('F-27: инструкция mTLS начинается с создания CA', () => {
  it('шаг `fd-mtls init` в инструкции есть', () => {
    expect(page).toContain('sudo fd-mtls init');
  });

  it('он стоит РАНЬШЕ выпуска сертификата', () => {
    // Заголовок блока — в словаре; в разметке от него остался ключ, по нему и
    // отсекаем инструкцию от остальной страницы.
    const guide = page.slice(page.indexOf("t('platformSecurityHowToAdd')"));
    const init = guide.indexOf('sudo fd-mtls init');
    const issue = guide.indexOf('sudo fd-mtls issue');
    expect(init, 'шага init нет в инструкции').toBeGreaterThan(-1);
    expect(issue, 'шага issue нет в инструкции').toBeGreaterThan(-1);
    expect(init).toBeLessThan(issue);
  });

  it('инструкция называет то, что init делает один раз и повторно не делает', () => {
    // `fd-mtls init` на существующем CA выходит с ошибкой и НЕ перезаписывает
    // его — иначе все выданные сертификаты стали бы недействительны.
    expect(helper).toContain('Переинициализация сделает НЕДЕЙСТВИТЕЛЬНЫМИ');
    // «один раз» встречается в инструкции дважды: в шаге про CA и в шаге про
    // пароль к `.p12`. Обе строки теперь в словаре — проверяем их там.
    expect(ru.platformSecurityStepCaBefore).toMatch(/[Оо]дин раз/);
    expect(ru.platformSecurityOnce).toMatch(/один раз/);
  });
});

describe('F-27: команды в инструкции существуют в самом хелпере', () => {
  it.each(['init', 'issue', 'revoke'])('глагол `%s` разбирается fd-mtls', (verb) => {
    expect(helper).toMatch(new RegExp(`^\\s*${verb}\\)`, 'm'));
  });

  it('блокер сервиса и инструкция панели зовут одну и ту же команду', () => {
    // Разъедутся — владелец получит из блокера одну команду, а из инструкции
    // другую, и решит, что панель сама не знает, чего хочет.
    expect(service).toContain('sudo fd-mtls init');
    expect(service).toContain('sudo fd-mtls issue macbook');
    expect(page).toContain('sudo fd-mtls issue macbook');
  });
});
