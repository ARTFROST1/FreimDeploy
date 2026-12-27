import type { ApiResult } from '@fd/shared';
import { toast } from 'sonner';
import { appPath, routePath } from '@/lib/base-path';

/** Форма, в которой ZodError уезжает в JSON, если конверт не нормализован. */
interface RawZodIssue {
  path?: (string | number)[];
  message?: string;
}

/**
 * Запасной разбор ответа, у которого нет `error.message` (QA F-04).
 *
 * Основное исправление — на сервере (server/src/lib/validator.ts, конверт
 * `{code,message}` для всех проверок схем). Этот разбор оставлен как страховка:
 * панель может общаться с сервером более старой версии (обновление ставится
 * архивом, и UI из dist может опередить бэкенд), и тогда единственное, что есть
 * в ответе — сырой список `issues`. Показать «Ошибка при настройке» вместо
 * «пароль короче 14 символов» — худшее, что здесь можно сделать.
 */
function messageFromError(raw: unknown, fallback: string): string {
  if (typeof raw !== 'object' || raw === null) return fallback;
  const err = raw as { message?: unknown; issues?: unknown };
  if (typeof err.message === 'string' && err.message.length > 0) return err.message;

  if (Array.isArray(err.issues)) {
    const parts = (err.issues as RawZodIssue[])
      .map((issue) => {
        if (typeof issue?.message !== 'string') return null;
        const field =
          Array.isArray(issue.path) && issue.path.length > 0 ? issue.path.join('.') : null;
        return field ? `«${field}»: ${issue.message}` : issue.message;
      })
      .filter((part): part is string => Boolean(part));
    if (parts.length > 0) return [...new Set(parts)].join('; ');
  }

  return fallback;
}

class ApiClient {
  private baseUrl = '';

  async request<T>(url: string, options?: RequestInit): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${url}`, {
        ...options,
        headers: {
          'Content-Type': 'application/json',
          ...options?.headers,
        },
        credentials: 'include',
      });
    } catch (err) {
      if (err instanceof TypeError) {
        const networkError = new Error('Ошибка сети. Проверьте подключение к серверу.') as Error & {
          isNetworkError: boolean;
        };
        networkError.isNetworkError = true;
        throw networkError;
      }
      throw err;
    }

    // 401 — это НЕ всегда «сессия кончилась». Тело читается всегда, а на логин
    // уводит ТОЛЬКО код SESSION_EXPIRED (его отдаёт auth-middleware, когда сессии
    // нет). Прочие 401 несут собственный код и важны вызывающему коду:
    //
    //   TOTP_REQUIRED — пароль верный, нужен второй фактор (страница входа);
    //   TOTP_INVALID  — код не подошёл;
    //   UNAUTHORIZED  — неверный пароль на защищённом действии (отключить TOTP,
    //                   сменить пароль) — показать inline, НЕ выкидывать.
    //
    // Раньше на любой 401 вне /login клиент делал редирект на /login. Из-за этого
    // неверный пароль при отключении TOTP выбрасывал из ЖИВОЙ сессии на страницу
    // входа, будто она истекла (QA F-48). А ещё раньше — до чтения тела — терялся
    // и TOTP_REQUIRED, из-за чего включение 2FA закрывало вход насовсем (F-04).
    const json = (await res.json()) as ApiResult<T> & { setupRequired?: boolean };

    const here = routePath();
    const onAuthPage = here.startsWith('/login') || here.startsWith('/setup');
    if (
      res.status === 401 &&
      !json.success &&
      json.error.code === 'SESSION_EXPIRED' &&
      !onAuthPage
    ) {
      window.location.href = appPath('/login');
      throw new Error('Unauthorized');
    }

    // Redirect to setup wizard when server signals setup is required
    if (json.setupRequired && !here.startsWith('/setup')) {
      window.location.href = appPath('/setup');
      throw new Error('Setup required');
    }

    if (!json.success) {
      const error = new Error(
        messageFromError(json.error, `Запрос не выполнен (HTTP ${res.status})`),
      ) as Error & {
        code: string;
        status: number;
        details?: unknown;
      };
      error.code = json.error.code;
      error.status = res.status;
      // Конверт ошибки объявляет `details` с самого начала
      // (packages/shared/src/types/api.ts), но клиент их выбрасывал — значит
      // отказ, который несёт не только текст, но и ДЕЙСТВИЕ, доезжал одним
      // абзацем в тост. Первый такой отказ — `fd-db --ensure` на закалённом
      // хосте (§3.32): в `details.command` лежит команда для SSH, из которой
      // карточка базы делает кнопку «скопировать».
      error.details = json.error.details;
      throw error;
    }

    return json.data;
  }

  private async requestWithRetry<T>(
    url: string,
    options?: RequestInit,
    maxRetries = 3,
  ): Promise<T> {
    let lastError: Error | undefined;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await this.request<T>(url, options);
      } catch (err) {
        lastError = err as Error;
        const isRetryable = this.isRetryable(err);
        if (!isRetryable || attempt === maxRetries) throw lastError;
        if (attempt === 0) toast.error('Нет связи с сервером, повторяем...');
        await this.delay(1000 * Math.pow(2, attempt));
      }
    }
    throw lastError!;
  }

  private isRetryable(err: unknown): boolean {
    if (err instanceof Error && 'isNetworkError' in err) return true;
    if (
      err instanceof Error &&
      'status' in err &&
      typeof (err as { status: unknown }).status === 'number' &&
      (err as { status: number }).status >= 500
    )
      return true;
    return false;
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * `retries: 0` — для опросов, у которых «сервера сейчас нет» это ОЖИДАЕМОЕ
   * состояние, а не сбой связи.
   *
   * По умолчанию GET переживает три ретрая с тостом «Нет связи с сервером» —
   * ровно то, что нужно случайной сетевой икоте. Но во время самообновления
   * панель перезапускается СПЕЦИАЛЬНО (спека 2026-09-07, §5.1), и карточка
   * «Обновления» читает падающий опрос как «перезапускается»: с ретраями
   * каждый трёхсекундный опрос растягивался бы на семь секунд и сыпал бы
   * красными тостами про потерю связи поверх штатного рестарта.
   */
  get<T>(url: string, options?: { retries?: number }) {
    return this.requestWithRetry<T>(url, undefined, options?.retries ?? 3);
  }

  post<T>(url: string, body?: unknown) {
    return this.request<T>(url, {
      method: 'POST',
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  put<T>(url: string, body?: unknown) {
    return this.request<T>(url, {
      method: 'PUT',
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  patch<T>(url: string, body?: unknown) {
    return this.request<T>(url, {
      method: 'PATCH',
      body: body ? JSON.stringify(body) : undefined,
    });
  }

  /**
   * `body` is optional and almost always absent — it exists for the one class
   * of DELETE that re-authenticates (dropping a managed database, task П6):
   * the password has to travel in the body, not in the query string, where it
   * would land in access logs and browser history.
   */
  delete<T>(url: string, body?: unknown) {
    return this.request<T>(url, {
      method: 'DELETE',
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
}

export const api = new ApiClient();
