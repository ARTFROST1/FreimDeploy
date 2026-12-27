import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import { buildWebhookUrl, WEBHOOK_DEPLOY_PATH } from '../webhook-url';
import { ru } from '../../i18n';

const SRC = resolve(import.meta.dirname, '../..');
const REPO = resolve(SRC, '../..');
const read = (rel: string): string => readFileSync(join(REPO, rel), 'utf8');

describe('buildWebhookUrl', () => {
  it('собирает адрес из origin, пути и id проекта', () => {
    expect(buildWebhookUrl('https://panel.example.com', 'proj-1')).toBe(
      'https://panel.example.com/api/webhooks/deploy/proj-1',
    );
  });

  it('без проекта отдаёт пустую строку — «показывать нечего», а не битый адрес', () => {
    expect(buildWebhookUrl('https://panel.example.com', null)).toBe('');
    expect(buildWebhookUrl('https://panel.example.com', undefined)).toBe('');
    expect(buildWebhookUrl('https://panel.example.com', '')).toBe('');
  });

  it('не даёт двойного слэша, если origin пришёл со слэшем на конце', () => {
    // Отправитель вебхука воспримет `//api` как ДРУГОЙ путь, и панель ответит
    // 404 — при том что и адрес, и панель выглядят исправными.
    expect(buildWebhookUrl('https://panel.example.com/', 'proj-1')).toBe(
      'https://panel.example.com/api/webhooks/deploy/proj-1',
    );
    expect(buildWebhookUrl('https://panel.example.com///', 'proj-1')).toBe(
      'https://panel.example.com/api/webhooks/deploy/proj-1',
    );
  });

  it('кодирует идентификатор', () => {
    expect(buildWebhookUrl('https://p.example', 'a b/c')).toBe(
      'https://p.example/api/webhooks/deploy/a%20b%2Fc',
    );
  });
});

/**
 * Панель ПУБЛИКУЕТ этот адрес наружу — третьей стороне, которая потом шлёт
 * по нему POST'ы. Расхождение с серверным маршрутом не даёт ни одной внятной
 * ошибки: GitHub честно доставит запрос, панель честно ответит 404, и обе
 * стороны будут выглядеть исправными.
 */
describe('§3.6: путь совпадает с тем, что регистрирует сервер', () => {
  it('роутер вебхуков смонтирован на /api/webhooks', () => {
    expect(read('server/src/routes/index.ts')).toContain("api.route('/webhooks'");
  });

  it('обработчик задеплоя зарегистрирован на /deploy/:projectId', () => {
    expect(read('server/src/routes/webhooks.ts')).toContain("'/deploy/:projectId'");
  });

  it('константа панели — конкатенация этих двух, без сюрпризов', () => {
    expect(WEBHOOK_DEPLOY_PATH).toBe('/api/webhooks/deploy');
    // Тот же путь стоит и в узком бакете rate-limit: разъедутся — вебхук
    // окажется без своего лимитера.
    expect(read('server/src/index.ts')).toContain(`'${WEBHOOK_DEPLOY_PATH}/*'`);
  });
});

describe('§3.6: страница проекта пользуется хелпером, а не шаблоном по месту', () => {
  const page = readFileSync(join(SRC, 'pages/project-settings.tsx'), 'utf8');

  it('импортирует buildWebhookUrl', () => {
    expect(page).toContain('buildWebhookUrl');
  });

  it('строки `/api/webhooks/deploy/` в .tsx не осталось', () => {
    expect(page).not.toContain('/api/webhooks/deploy/');
  });
});

/**
 * §3.6: ротация секрета вебхука ломает УЖЕ НАСТРОЕННЫЙ вебхук — старое
 * значение перестаёт подходить в тот же миг, и каждый следующий push получает
 * `401`, неотличимый от «неверная подпись». Владелец узнаёт об этом не по
 * ошибке, а по тишине: деплои просто перестают происходить. Одноклик без
 * вопроса тут был единственным разрушительным действием страницы без
 * подтверждения.
 */
describe('§3.6: ротация и отзыв секрета вебхука спрашивают подтверждение', () => {
  const page = readFileSync(join(SRC, 'pages/project-settings.tsx'), 'utf8');

  it('страница берёт императивное подтверждение панели, а не window.confirm', () => {
    expect(page).toContain(
      "import { ConfirmDialog, confirmAction } from '@/components/confirm-dialog'",
    );
  });

  it('кнопка выдачи ведёт через обёртку с вопросом, а не прямо в мутацию', () => {
    expect(page).toContain('onClick={() => void rotateWebhookSecret()}');
    expect(page).not.toContain('onClick={() => issueWebhookSecretMutation.mutate()}');
  });

  it('кнопка отзыва — тоже', () => {
    expect(page).toContain('onClick={() => void revokeWebhookSecretWithConfirm()}');
    expect(page).not.toContain('onClick={() => revokeWebhookSecretMutation.mutate()}');
  });

  it('ПЕРВАЯ выдача вопроса не задаёт — ломать ещё нечего', () => {
    const fn = page.slice(
      page.indexOf('const rotateWebhookSecret'),
      page.indexOf('const revokeWebhookSecretWithConfirm'),
    );
    expect(fn).toContain('if (project?.hasWebhookSecret)');
    // Отказ = ничего не делать: ранний выход обязан остаться ранним выходом.
    expect(fn).toContain('if (!confirmed) return;');
  });

  /**
   * Волна 5: тексты диалогов уехали в словарь. Читать их из `.tsx` больше
   * нельзя — и не потому, что «строка переехала», а потому, что в комментарии
   * над `rotateWebhookSecret` цена ОПИСАНА теми же словами: тест зеленел бы на
   * доке, даже если бы из самого диалога текст выкинули.
   */
  it('текст называет цену, а не переспрашивает «вы уверены»', () => {
    expect(page).toContain("t('projectsSettingsRotateDescription')");
    expect(page).toContain("t('projectsSettingsRevokeDescription')");
    for (const text of [
      ru.projectsSettingsRotateDescription,
      ru.projectsSettingsRevokeDescription,
    ]) {
      expect(text).toContain('401');
      // `\w` кириллицу не ловит — падеж перечисляем явно.
      expect(text).toMatch(/настройк[аиеу]?[хй]? репозитория/);
    }
  });
});
