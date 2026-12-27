export { cn } from './lib/utils';
export { useTheme, initTheme, type Theme } from './hooks/use-theme';

export * from './components/ui/accordion';
export * from './components/ui/alert';
export * from './components/ui/avatar';
export * from './components/ui/badge';
export * from './components/ui/breadcrumb';
export * from './components/ui/button';
export * from './components/ui/card';
export * from './components/ui/collapsible';
export * from './components/ui/command';
export * from './components/ui/dialog';
export * from './components/ui/dropdown-menu';
export * from './components/ui/input';
export * from './components/ui/label';
export * from './components/ui/otp-input';
export * from './components/ui/popover';
export * from './components/ui/progress';
export * from './components/ui/scroll-area';
export * from './components/ui/select';
export * from './components/ui/separator';
export * from './components/ui/sheet';
export * from './components/ui/skeleton';
export * from './components/ui/sonner';
export * from './components/ui/switch';
export * from './components/ui/table';
export * from './components/ui/tabs';
export * from './components/ui/tooltip';

// `./components/ui/chart` НЕ в этом барреле намеренно (задача 2 волны
// «Скорость и палец», ревью §2.2). Модуль тянет recharts. Проверено: сама
// по себе эта строка НЕ была причиной утечки recharts во входной чанк
// панели (та была в физическом размещении `clsx`/`tailwind-merge` рядом с
// recharts внутри чанка `charts` — см. комментарий в `ui/vite.config.ts`,
// который её и разрывает) — но `export *` из барреля всё равно рискованная
// гигиена API: она не гарантирует tree-shaking при любых условиях сборки,
// и следующий такой же случайный вход был бы вопросом времени. Единственный
// потребитель (`ui/src/components/metric-card.tsx`) импортирует chart
// отдельным подпутём — `@fd/uikit/chart` (package.json → exports).
