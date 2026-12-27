import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Страж авторского порядка. Проверяет не хелпер (он тривиален), а его
 * ПРЕДПОСЫЛКУ: что в контенте лендинга есть массивы, чей порядок в файле
 * отличается от алфавитного по id. Пока это так, `inFileOrder` обязателен
 * везде, где массив рендерится, и удалять его нельзя.
 */
const HOME = resolve(process.cwd(), 'src/content/home');

function arrays(): Array<[string, Array<{ id: string }>]> {
  return readdirSync(HOME)
    .filter((f) => f.endsWith('.json'))
    .map((f) => [f.replace(/\.json$/, ''), JSON.parse(readFileSync(resolve(HOME, f), 'utf-8'))])
    .filter((pair): pair is [string, Array<{ id: string }>] => Array.isArray(pair[1]));
}

describe('порядок элементов в контенте', () => {
  it('у каждого элемента массива есть id — иначе порядок не восстановить', () => {
    for (const [name, items] of arrays()) {
      for (const [i, item] of items.entries()) {
        expect(item.id, `${name}[${i}] без id`).toBeTruthy();
      }
    }
  });

  it('id уникальны внутри коллекции — иначе карта порядка теряет элементы', () => {
    for (const [name, items] of arrays()) {
      const ids = items.map((i) => i.id);
      expect(new Set(ids).size, `дубли id в ${name}`).toBe(ids.length);
    }
  });

  it('порядок в файле НЕ алфавитный — значит getCollection его перемешает', () => {
    const meaningful = arrays().filter(([, items]) => items.length > 2);
    const shuffled = meaningful.filter(([, items]) => {
      const ids = items.map((i) => i.id);
      return ids.join() !== [...ids].sort().join();
    });
    // Хотя бы одна коллекция обязана быть в неалфавитном порядке — иначе этот
    // страж перестал что-либо охранять и его надо пересматривать, а не удалять.
    expect(shuffled.length).toBeGreaterThan(0);
  });
});
