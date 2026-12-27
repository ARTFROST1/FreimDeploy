import { toast } from 'sonner';

import { copyToClipboard, copyFeedback } from '@/lib/clipboard';

/**
 * Кнопка «Скопировать» целиком: копирование + тост (ROADMAP §6.20б).
 *
 * Тот же раздел труда, что у `confirm-store.ts` / `confirm-dialog.tsx`: вся
 * логика и все тексты — в чистом `ui/src/lib/clipboard.ts` (он и покрыт
 * тестами), здесь остаётся тонкая половина, которую без sonner не написать.
 *
 * Возвращает `true`, только когда значение действительно легло в буфер, — это
 * нужно вызывающим с галочкой «Скопировано» рядом с кнопкой: рисовать её на
 * неудачном копировании значило бы повторить исходный дефект, просто другим
 * элементом.
 */
export async function copyWithToast(value: string): Promise<boolean> {
  const outcome = await copyToClipboard(value);
  const feedback = copyFeedback(outcome, value);

  if (feedback.tone === 'success') {
    toast.success(feedback.title);
  } else {
    // Долгий тост: значение в нём — то, что человек сейчас будет выделять
    // мышью, и четырёх секунд на это не хватает.
    toast.warning(feedback.title, { description: feedback.description, duration: 20_000 });
  }

  return outcome === 'copied';
}
