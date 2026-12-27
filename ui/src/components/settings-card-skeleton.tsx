import { Card, CardHeader, CardContent, Skeleton } from '@fd/uikit';

// Примитив `Skeleton` из @fd/uikit, а не свой `animate-pulse rounded bg-muted`:
// у примитива другая заливка (`bg-primary/10`), и страница со своими четырьмя
// самодельными полосками грузилась заметно иначе, чем все соседние.
export function CardSkeleton() {
  return (
    <Card>
      <CardHeader>
        <Skeleton className="h-5 w-32" />
        <Skeleton className="h-4 w-48" />
      </CardHeader>
      <CardContent>
        <div className="space-y-3">
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-3/4" />
        </div>
      </CardContent>
    </Card>
  );
}
