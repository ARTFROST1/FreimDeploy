import type { DomainReadiness, DomainCheck } from '@/api/projects';

/**
 * Свёрнутое состояние домена — одна строка вместо трёх (QA F-45).
 *
 * Три состояния проверки (DNS / сертификат / сайт по HTTPS) никуда не делись:
 * они и есть единственный честный ответ на вопрос «домен готов?» (F-39). Но на
 * виду в списке их быть не должно — у Vercel в свёрнутой строке ровно имя,
 * бейдж и два действия, а подробности разворачиваются по требованию.
 *
 * Свёртка выбирает ПЕРВОЕ незелёное состояние в естественном порядке: DNS →
 * сертификат → сайт. Порядок не косметический — сертификат не выпускается, пока
 * имя не показывает сюда, и сайт не проверяется, пока нет сертификата. Назвать
 * владельцу нужно то, что чинится сейчас, а не последнее в списке.
 */
export type DomainStatusTone = 'ok' | 'attention' | 'unknown';

export interface DomainStatusSummary {
  label: string;
  tone: DomainStatusTone;
  /**
   * Разворачивать подробности без нажатия. «Само, когда что-то не так»: если
   * домен не работает, прятать причину за ещё одним кликом — это ровно та
   * перегородка, из-за которой владелец не понимал, что делать дальше.
   */
  expand: boolean;
}

const CHECK_LABELS: Record<
  'dns' | 'certificate' | 'https',
  Record<DomainCheck['state'], string>
> = {
  dns: {
    ok: 'DNS в порядке',
    pending: 'Ждём DNS',
    failed: 'DNS ведёт не сюда',
    skipped: 'DNS не проверен',
  },
  certificate: {
    ok: 'Сертификат выпущен',
    pending: 'Ждём сертификат',
    failed: 'Сертификат не выпущен',
    skipped: 'Сертификат не проверен',
  },
  https: {
    ok: 'Сайт отвечает',
    pending: 'Сайт ещё не отвечает',
    failed: 'Сайт отвечает ошибкой',
    skipped: 'Сайт не проверен',
  },
};

/**
 * `skipped` — не «плохо»: сертификат и HTTPS намеренно не проверяются, пока имя
 * показывает не сюда. Виновата в этом случае строка DNS, и назвать надо её.
 */
function firstProblem(readiness: DomainReadiness): string {
  const order = [
    ['dns', readiness.dns],
    ['certificate', readiness.certificate],
    ['https', readiness.https],
  ] as const;
  for (const [key, check] of order) {
    if (check.state === 'failed' || check.state === 'pending')
      return CHECK_LABELS[key][check.state];
  }
  return 'Настройка не завершена';
}

export function domainStatus(input: {
  readiness?: DomainReadiness | null;
  sslStatus?: string | null;
}): DomainStatusSummary {
  const { readiness, sslStatus } = input;

  // Живая проверка старше любого нашего конфига: она измерена снаружи, а
  // sslStatus — это то, что панель у себя записала (F-39).
  if (readiness) {
    return readiness.ready
      ? { label: 'Работает', tone: 'ok', expand: false }
      : { label: firstProblem(readiness), tone: 'attention', expand: true };
  }

  if (sslStatus === 'active') return { label: 'Работает', tone: 'ok', expand: false };
  if (sslStatus === 'error') {
    return { label: 'Ошибка сертификата', tone: 'attention', expand: true };
  }

  // Свежепривязанный домен: ничего ещё не известно, и это не повод пугать.
  return { label: 'Не проверялся', tone: 'unknown', expand: false };
}
