import { describe, it, expect } from 'vitest';
import {
  notifyFormFromSettings,
  buildNotifySettingsPayload,
  summarizeNotifyTest,
  NOTIFY_SECRET_MASK,
} from '../notify-settings';

describe('notifyFormFromSettings', () => {
  it('reads a fresh install (nothing saved) as: empty fields, failed=ON, success=OFF', () => {
    expect(notifyFormFromSettings({})).toEqual({
      telegramToken: '',
      telegramChatId: '',
      webhookUrl: '',
      onSuccess: false,
      onFailed: true,
    });
  });

  it('mirrors the masked secret fields and the plain chat id/flags as saved', () => {
    const form = notifyFormFromSettings({
      notify_telegram_token: NOTIFY_SECRET_MASK,
      notify_telegram_chat_id: '-100200300',
      notify_webhook_url: NOTIFY_SECRET_MASK,
      notify_on_deploy_success: 'true',
      notify_on_deploy_failed: 'false',
    });
    expect(form).toEqual({
      telegramToken: NOTIFY_SECRET_MASK,
      telegramChatId: '-100200300',
      webhookUrl: NOTIFY_SECRET_MASK,
      onSuccess: true,
      onFailed: false,
    });
  });
});

describe('buildNotifySettingsPayload', () => {
  it('always sends the chat id and both flags', () => {
    const payload = buildNotifySettingsPayload({
      telegramToken: '',
      telegramChatId: '123',
      webhookUrl: '',
      onSuccess: true,
      onFailed: false,
    });
    expect(payload).toMatchObject({
      notify_telegram_chat_id: '123',
      notify_on_deploy_success: 'true',
      notify_on_deploy_failed: 'false',
    });
  });

  it('omits a secret field left as the mask — never re-encrypts the placeholder', () => {
    const payload = buildNotifySettingsPayload({
      telegramToken: NOTIFY_SECRET_MASK,
      telegramChatId: '123',
      webhookUrl: NOTIFY_SECRET_MASK,
      onSuccess: false,
      onFailed: true,
    });
    expect(payload.notify_telegram_token).toBeUndefined();
    expect(payload.notify_webhook_url).toBeUndefined();
  });

  it('sends a secret field once the owner typed a real value', () => {
    const payload = buildNotifySettingsPayload({
      telegramToken: '123456:AAA-new-token',
      telegramChatId: '123',
      webhookUrl: 'https://hooks.example.com/x',
      onSuccess: false,
      onFailed: true,
    });
    expect(payload.notify_telegram_token).toBe('123456:AAA-new-token');
    expect(payload.notify_webhook_url).toBe('https://hooks.example.com/x');
  });

  it('sends an empty secret field (owner cleared it) — clears the channel', () => {
    const payload = buildNotifySettingsPayload({
      telegramToken: '',
      telegramChatId: '123',
      webhookUrl: '',
      onSuccess: false,
      onFailed: true,
    });
    expect(payload.notify_telegram_token).toBe('');
    expect(payload.notify_webhook_url).toBe('');
  });
});

describe('summarizeNotifyTest', () => {
  it('warns when neither channel is configured', () => {
    expect(summarizeNotifyTest({ telegram: null, webhook: null })).toEqual({
      tone: 'warning',
      text: 'Ни один канал не настроен',
    });
  });

  it('reports success when both configured channels delivered', () => {
    const result = summarizeNotifyTest({ telegram: true, webhook: true });
    expect(result.tone).toBe('success');
    expect(result.text).toContain('Telegram ✓');
    expect(result.text).toContain('Webhook ✓');
  });

  it('reports error when a configured channel failed to deliver', () => {
    const result = summarizeNotifyTest({ telegram: false, webhook: true });
    expect(result.tone).toBe('error');
    expect(result.text).toContain('Telegram ✗');
    expect(result.text).toContain('Webhook ✓');
  });

  it('only mentions channels that are actually configured', () => {
    const result = summarizeNotifyTest({ telegram: true, webhook: null });
    expect(result.text).toContain('Telegram');
    expect(result.text).not.toContain('Webhook');
  });
});
