import { describe, expect, it } from 'vitest';
import {
  entryFormActions,
  isBlankFieldValue,
  missingRequiredFields,
} from '../lib/entry-form-actions';

// Форма схемы блога из настоящего content.schema.json: три обязательных поля.
const blogSchema = {
  type: 'object',
  required: ['title', 'description', 'date'],
  properties: {
    title: { type: 'string' },
    description: { type: 'string' },
    date: { type: 'string', format: 'date' },
    author: { type: 'string' },
    tags: { type: 'array', items: { type: 'string' } },
    draft: { type: 'boolean' },
  },
} as unknown as Parameters<typeof missingRequiredFields>[0];

/** То, чем `blankItem` наполняет НОВУЮ форму: строки — '', массивы — [], флаги — false. */
const blank = { title: '', description: '', date: '', author: '', tags: [], draft: false };
const filled = { ...blank, title: 'Заголовок', description: 'Описание', date: '2026-09-06' };

describe('isBlankFieldValue', () => {
  it('пусто: отсутствие, пустая строка, пробелы, пустой массив', () => {
    expect(isBlankFieldValue(undefined)).toBe(true);
    expect(isBlankFieldValue(null)).toBe(true);
    expect(isBlankFieldValue('')).toBe(true);
    expect(isBlankFieldValue('   ')).toBe(true);
    expect(isBlankFieldValue([])).toBe(true);
  });

  it('НЕ пусто: false и 0 — осмысленные значения, а не «не заполнено»', () => {
    expect(isBlankFieldValue(false)).toBe(false);
    expect(isBlankFieldValue(0)).toBe(false);
    expect(isBlankFieldValue('текст')).toBe(false);
    expect(isBlankFieldValue(['тег'])).toBe(false);
  });
});

describe('missingRequiredFields', () => {
  it('на нетронутой новой форме пустуют все три обязательных', () => {
    expect(missingRequiredFields(blogSchema, blank)).toEqual(['title', 'description', 'date']);
  });

  it('заполненная форма не должна ничего', () => {
    expect(missingRequiredFields(blogSchema, filled)).toEqual([]);
  });

  it('необязательные поля не считаются', () => {
    expect(missingRequiredFields(blogSchema, { ...filled, author: '', tags: [] })).toEqual([]);
  });

  it('схемы нет или required не объявлен — не запираем ничего', () => {
    expect(missingRequiredFields(undefined, blank)).toEqual([]);
    expect(missingRequiredFields({ type: 'object' } as never, blank)).toEqual([]);
  });
});

describe('entryFormActions', () => {
  it('НОВАЯ пустая запись: обе кнопки заперты — иначе слаг замёрзнет как «item»', () => {
    expect(
      entryFormActions({
        isCreate: true,
        isDirty: true,
        missingRequiredCount: 3,
        savedAsDraft: false,
      }),
    ).toEqual({ canSaveDraft: false, canPublish: false });
  });

  it('новая запись с заполненными обязательными: обе активны', () => {
    expect(
      entryFormActions({
        isCreate: true,
        isDirty: true,
        missingRequiredCount: 0,
        savedAsDraft: false,
      }),
    ).toEqual({ canSaveDraft: true, canPublish: true });
  });

  it('черновик только что сохранён: сохранять нечего, но опубликовать можно', () => {
    expect(
      entryFormActions({
        isCreate: false,
        isDirty: false,
        missingRequiredCount: 0,
        savedAsDraft: true,
      }),
    ).toEqual({ canSaveDraft: false, canPublish: true });
  });

  it('только что опубликовано и не менялось: заперты обе — лишний коммит и пересборка не нужны', () => {
    expect(
      entryFormActions({
        isCreate: false,
        isDirty: false,
        missingRequiredCount: 0,
        savedAsDraft: false,
      }),
    ).toEqual({ canSaveDraft: false, canPublish: false });
  });

  it('появилась правка — обе снова активны', () => {
    expect(
      entryFormActions({
        isCreate: false,
        isDirty: true,
        missingRequiredCount: 0,
        savedAsDraft: false,
      }),
    ).toEqual({ canSaveDraft: true, canPublish: true });
  });

  // QA-9: сервер намеренно прощает черновику незаполненные обязательные поля,
  // чтобы недописанное можно было отложить. Строгий гейт действует ТОЛЬКО на
  // создании — иначе эта возможность умерла бы.
  it('ПРАВКА черновика с пустыми обязательными — сохранение НЕ запирается (QA-9)', () => {
    expect(
      entryFormActions({
        isCreate: false,
        isDirty: true,
        missingRequiredCount: 2,
        savedAsDraft: true,
      }),
    ).toEqual({ canSaveDraft: true, canPublish: true });
  });
});
