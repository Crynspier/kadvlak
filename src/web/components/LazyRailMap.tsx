import { lazy, Suspense } from 'react';
import type { MapRouteStop, MapTransferStop, RailMapProps } from './RailMap';

export type { MapRouteStop, MapTransferStop, RailMapProps };

const RailMapInner = lazy(() => import('./RailMap'));

export function RailMap(props: RailMapProps) {
  const heightClass = props.heightClass ?? 'h-[320px]';
  return (
    <Suspense
      fallback={
        <div
          className={`w-full ${heightClass} rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface-subtle)] flex items-center justify-center text-xs text-[var(--fg-subtle)]`}
        >
          {props.lang === 'en' ? 'Loading map…' : 'Učitavanje karte…'}
        </div>
      }
    >
      <RailMapInner {...props} />
    </Suspense>
  );
}
