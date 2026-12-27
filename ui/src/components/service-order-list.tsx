import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { GripVertical, Loader2, Save } from 'lucide-react';
import type { Service } from '@fd/shared';

import { Button } from '@fd/uikit';
import { cn } from '@/lib/utils';
import { ServiceCard } from '@/components/service-card';
import { reorderServices } from '@/api/services';
import { mutationErrorText } from '@/lib/mutation-error';
import { moveItem, sameOrder, SERVICE_ORDER_NOTE } from '@/lib/service-order';
import { ru, t } from '@/i18n';

export interface ServiceOrderListProps {
  projectId: string;
  services: Service[];
  /** `manage_projects` — то же право, которым закрыт `PUT /:id/services/order`. */
  canReorder: boolean;
}

/**
 * Список сервисов проекта с перетаскиванием порядка (ROADMAP §9.6).
 *
 * Порядок решает, кто PRIMARY, то есть кому достаётся платформенный адрес
 * `<проект>.<платформа>` (инвариант 19 карты `docs/map/pipeline.md`). До
 * серверной половины колонку `sort_order` писал только деплой из `services[]`
 * файла — у проекта БЕЗ файла сменить главный сервис было нечем.
 *
 * Перетаскивание — на нативном HTML5 drag-and-drop, без новой зависимости
 * (правило 8 AGENTS.md): пять строк максимум, виртуализация и коллизии
 * прокрутки здесь не при чём. Рядом с ручкой — стрелки вверх/вниз, и это не
 * дубль: нативный DnD недоступен с клавиатуры вовсе, а ручка без клавиатурного
 * пути закрыла бы перестановку тем, кто мышью не работает.
 *
 * Порядок применяется ЯВНОЙ кнопкой, а не на каждый `drop`: перестановка на
 * три позиции — это три промежуточных состояния, каждое из которых сервер
 * применил бы вместе с новым конфигом Caddy (маршрут перекатывает хост).
 * Поэтому же — инвариант 10: локальный черновик сеется по СМЕНЕ порядка,
 * приехавшего с сервера, а не на каждый ответ ключа `['project', id]`.
 */
export function ServiceOrderList({ projectId, services, canReorder }: ServiceOrderListProps) {
  const queryClient = useQueryClient();
  const serverIds = services.map((s) => s.id);

  const [orderedIds, setOrderedIds] = useState<string[]>(serverIds);
  const [dragIndex, setDragIndex] = useState<number | null>(null);

  // Инвариант 10 в его перестановочном виде: засев по смене САМОГО порядка
  // (а он и есть содержимое формы), а не по новой ссылке на массив — иначе
  // любой рефетч `['project', id]`, включая refetchOnWindowFocus, откатывал бы
  // несохранённую перестановку молча.
  const serverKey = serverIds.join('|');
  useEffect(() => {
    setOrderedIds(serverKey ? serverKey.split('|') : []);
  }, [serverKey]);

  const byId = new Map(services.map((s) => [s.id, s]));
  const rows = orderedIds.map((id) => byId.get(id)).filter((s): s is Service => !!s);
  const dirty = !sameOrder(orderedIds, serverIds);

  const saveMutation = useMutation({
    mutationFn: () => reorderServices(projectId, orderedIds),
    onSuccess: () => {
      toast.success(t('componentsServiceOrderSaved'));
      queryClient.invalidateQueries({ queryKey: ['project', projectId] });
    },
    // Инвариант 12: сервер отказывает предметно — неполный список, чужой id.
    onError: (err) => toast.error(mutationErrorText(err, t('componentsServiceOrderFailed'))),
  });

  const move = (from: number, to: number) => setOrderedIds((prev) => moveItem(prev, from, to));

  if (!canReorder) {
    return (
      <div className="space-y-2">
        {rows.map((service) => (
          <ServiceCard key={service.id} projectId={projectId} service={service} compact />
        ))}
      </div>
    );
  }

  return (
    <div className="space-y-2">
      {rows.map((service, index) => (
        <div
          key={service.id}
          className={cn(
            'flex items-start gap-1 rounded-lg transition-colors',
            dragIndex === index && 'opacity-50',
          )}
          onDragOver={(e) => {
            if (dragIndex === null) return;
            e.preventDefault();
            if (dragIndex !== index) {
              move(dragIndex, index);
              setDragIndex(index);
            }
          }}
        >
          <button
            type="button"
            draggable
            onDragStart={() => setDragIndex(index)}
            onDragEnd={() => setDragIndex(null)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowUp') {
                e.preventDefault();
                move(index, index - 1);
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                move(index, index + 1);
              }
            }}
            aria-label={ru.componentsServiceOrderHandleAria(service.name)}
            title={t('componentsServiceOrderHandleTitle')}
            className="mt-3 cursor-grab rounded p-1 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing"
          >
            <GripVertical className="h-4 w-4" />
          </button>
          <div className="min-w-0 flex-1">
            <ServiceCard projectId={projectId} service={service} compact />
          </div>
        </div>
      ))}

      <p className="pt-1 text-micro text-muted-foreground">{SERVICE_ORDER_NOTE}</p>

      {dirty && (
        <div className="flex items-center gap-2">
          <Button size="sm" onClick={() => saveMutation.mutate()} disabled={saveMutation.isPending}>
            {saveMutation.isPending ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Save className="h-4 w-4" />
            )}
            {t('componentsServiceOrderSave')}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => setOrderedIds(serverIds)}
            disabled={saveMutation.isPending}
          >
            {t('componentsServiceOrderCancel')}
          </Button>
        </div>
      )}
    </div>
  );
}
