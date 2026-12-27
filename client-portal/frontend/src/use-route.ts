import { useCallback, useEffect, useRef, useState } from 'react';
import { parseRoute, formatRoute, type Route } from './lib/route';
import { t } from './i18n';

/**
 * Hash-роутер портала (каталог-UX, спека D1 / шаг A2) — единственное место,
 * где живут подписка на `hashchange`, dirty-guard навигации и `beforeunload`.
 * Чистая грамматика роутов — в lib/route.ts (там же её юнит-тесты); этот файл
 * сознательно НЕ в lib/: он тянет react и `window`, а CI-шаг юнит-тестов
 * идёт до установки фронтовых зависимостей (см. lib/route.ts, шапка).
 *
 * Контракт:
 *  - `route` — источник правды для App: `parseRoute(location.hash)`,
 *    обновляется только через принятый `hashchange` или `replace`;
 *  - `navigate(route)` — обычный переход: пишет `location.hash`, браузер
 *    поднимает `hashchange`, и переход проходит через ТОТ ЖЕ guard, что и
 *    ручная правка адресной строки / кнопка «назад» — один путь на всех;
 *  - `replace(route)` — переход БЕЗ записи в историю и БЕЗ guard'а
 *    (`history.replaceState` не поднимает `hashchange` — состояние
 *    обновляется здесь же руками). Для служебных переписываний URL:
 *    new→slug после первого сохранения, откат на список при битом deep-link;
 *  - `dirtyRef` — App держит его актуальным (экраны репортят через свои
 *    onDirtyChange). Guard: dirty + смена hash → `window.confirm`; отказ →
 *    прежний hash возвращается через `history.replaceState` (второго
 *    confirm НЕТ — replaceState не поднимает `hashchange`), состояние не
 *    трогается. Согласие (или чистая форма) — принятая навигация СПИСЫВАЕТ
 *    dirtyRef: прежний экран либо размонтируется, либо сам сбросится и
 *    отрепортит свежее значение; без этого списания флаг умершего экрана
 *    (Editor не репортит false при размонтировании) давал бы ложный confirm
 *    на следующем переходе.
 *  - `beforeunload` при dirty — тоже здесь (единственное место в SPA):
 *    закрытие вкладки/перезагрузка ловится нативным «покинуть сайт?».
 */
export interface RouteApi {
  route: Route;
  navigate: (route: Route) => void;
  replace: (route: Route) => void;
  dirtyRef: { current: boolean };
}

/** `location.hash` без потери pathname/query — `replaceState` требует
 *  полный относительный URL, голый '#…' у части браузеров сбрасывает путь. */
function urlWithHash(hash: string): string {
  return window.location.pathname + window.location.search + (hash || '#/');
}

export function useRoute(): RouteApi {
  const [route, setRoute] = useState<Route>(() => parseRoute(window.location.hash));
  const dirtyRef = useRef(false);
  // Последний ПРИНЯТЫЙ hash — то, что вернём в адресную строку при отказе
  // от навигации. Не `route` (он нормализован parseRoute'ом и мог бы
  // «улучшить» hash, который клиент никуда не уводил), а сырой hash как был.
  const acceptedHashRef = useRef(window.location.hash);

  useEffect(() => {
    const onHashChange = () => {
      const nextHash = window.location.hash;
      if (nextHash === acceptedHashRef.current) return;
      if (dirtyRef.current && !window.confirm(t('routeDiscardConfirm'))) {
        // Отказ: вернуть прежний hash БЕЗ смены состояния и БЕЗ повторного
        // confirm — replaceState не поднимает hashchange, так что этот
        // обработчик от отката не перезапустится.
        window.history.replaceState(null, '', urlWithHash(acceptedHashRef.current));
        return;
      }
      // Принято: несохранённое либо отсутствовало, либо явно списано
      // клиентом — см. контракт dirtyRef в шапке.
      dirtyRef.current = false;
      acceptedHashRef.current = nextHash;
      setRoute(parseRoute(nextHash));
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  // Единственный beforeunload SPA — Editor/каталог свои копии больше не
  // вешают (drift-guard: __tests__/route-wiring.test.ts). Кастомный текст
  // браузеры не показывают — только нативный «покинуть сайт?».
  useEffect(() => {
    const handler = (e: BeforeUnloadEvent) => {
      if (dirtyRef.current) {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, []);

  const navigate = useCallback((next: Route) => {
    // Через location.hash, не напрямую в состояние: программный переход
    // обязан пройти тот же hashchange-guard, что и ручной (один путь).
    window.location.hash = formatRoute(next);
  }, []);

  const replace = useCallback((next: Route) => {
    const hash = formatRoute(next);
    window.history.replaceState(null, '', urlWithHash(hash));
    acceptedHashRef.current = hash;
    // replaceState не поднимает hashchange — состояние обновляем руками.
    setRoute(parseRoute(hash));
  }, []);

  return { route, navigate, replace, dirtyRef };
}
