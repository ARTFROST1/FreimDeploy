/**
 * Адрес редиректа с сохранённой query-строкой. `search` — `location.search`
 * (начинается с `?` или пустая).
 */
export function preserveSearch(to: string, search: string): string {
  if (!search) return to;
  const params = search.startsWith('?') ? search.slice(1) : search;
  if (!params) return to;
  return to.includes('?') ? `${to}&${params}` : `${to}?${params}`;
}
